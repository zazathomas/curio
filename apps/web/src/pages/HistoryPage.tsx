import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { isAutomaticVersion } from '@curio/shared/versionPruning';
import { DEFAULT_MAX_VERSIONS_PER_ARTIFACT } from '@curio/shared/schemas';
import { api, ApiError, type ArtifactView, type MeResponse, type VersionView } from '../lib/api';
import { DiffView } from '../components/DiffView';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect } from '../components/CurioSelect';
import { MaxVersionsDialog } from '../components/MaxVersionsDialog';

export interface HistoryPageProps {
  me: MeResponse | null;
}

/** An exact comparison of two published versions. */
export interface HistoryRange {
  from: number;
  to: number;
}

export const INVALID_RANGE_MESSAGE =
  'This link does not name an exact version range: "from" and "to" must both be positive integers. Choose two versions below to compare.';

/**
 * The exact range named by the URL (`?from=4&to=5`, e.g. from a source pin's diff link):
 * `null` when the URL names no range, `'invalid'` when it names a malformed one. A malformed
 * range is reported as such — never silently replaced by a different diff.
 */
export function parseHistoryRange(params: URLSearchParams): HistoryRange | 'invalid' | null {
  const rawFrom = params.get('from');
  const rawTo = params.get('to');
  if (rawFrom === null && rawTo === null) return null;
  const parse = (raw: string | null): number | null => {
    if (raw === null || !/^[1-9]\d*$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  };
  const from = parse(rawFrom);
  const to = parse(rawTo);
  return from === null || to === null ? 'invalid' : { from, to };
}

type DiffState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; unified: string; files: { file: string; patch: string; status: string }[] }
  | { kind: 'invalid'; message: string }
  | { kind: 'pruned'; message: string }
  | { kind: 'error'; message: string };

function sameRange(a: HistoryRange | null, b: HistoryRange): boolean {
  return a !== null && a.from === b.from && a.to === b.to;
}

/** A version-limit update only changes stored version rows when it actually truncated some. */
export function shouldRefreshVersionsAfterLimitUpdate(result: { truncated_versions: number[] }): boolean {
  return result.truncated_versions.length > 0;
}

/** Who made a version: the author's email, 'You' for the signed-in reader, or 'Automatic' for system snapshots. */
export function versionAuthorLabel(
  version: Pick<VersionView, 'version' | 'author_id' | 'author_email' | 'client' | 'change_note'>,
  viewerEmail: string | null,
): string {
  if (isAutomaticVersion({
    version: version.version,
    createdBy: version.author_id,
    createdVia: version.client,
    changeNote: version.change_note,
  })) {
    return 'Automatic';
  }
  const email = version.author_email?.trim() ?? '';
  if (email.length === 0) return '—';
  if (viewerEmail !== null && email.toLowerCase() === viewerEmail.trim().toLowerCase()) return 'You';
  return email;
}

/**
 * Version history with unified and side-by-side diffs (VS-4).
 *
 * `?from=N&to=M` opens exactly that comparison and keeps opening it after newer versions
 * are published; a malformed range or a pruned version is reported in place of a diff.
 */
export function HistoryPage({ me }: HistoryPageProps) {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? '';
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = useMemo(() => parseHistoryRange(searchParams), [searchParams]);
  const requestedRef = useRef(requested);
  requestedRef.current = requested;
  // Monotonic guard for follow-up version refreshes after restores/limit changes.
  const versionsSeqRef = useRef(0);

  const [artifact, setArtifact] = useState<ArtifactView | null>(null);
  const [maxVersionsOpen, setMaxVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<VersionView[]>([]);
  const [range, setRange] = useState<HistoryRange | null>(
    requested !== null && requested !== 'invalid' ? requested : null,
  );
  const [diffState, setDiffState] = useState<DiffState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    Promise.all([api.versions(slug), api.getArtifact(slug).catch(() => null)])
      .then(([result, art]) => {
        if (cancelled) return;
        setVersions(result.versions);
        if (art) setArtifact(art);
        // Only an unparameterised visit defaults to the latest two versions; an exact range in
        // the URL (valid or not) always wins over the default.
        if (requestedRef.current !== null) return;
        const latest = result.versions[0];
        const previous = result.versions[1] ?? result.versions[0];
        if (latest && previous) setRange({ from: previous.version, to: latest.version });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Could not load versions.');
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  // URL and selection converge on one range, and that exact range — nothing else — is diffed.
  useEffect(() => {
    if (requested === 'invalid') {
      setRange(null);
      setDiffState((current) =>
        current.kind === 'invalid' ? current : { kind: 'invalid', message: INVALID_RANGE_MESSAGE },
      );
      return;
    }
    if (requested !== null && !sameRange(range, requested)) {
      setRange(requested);
      return;
    }
    if (!slug || range === null) return;
    let cancelled = false;
    setDiffState({ kind: 'loading' });
    api
      .diff(slug, range.from, range.to)
      .then((result) => {
        if (cancelled) return;
        setDiffState({ kind: 'ready', unified: result.unified, files: result.files });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.code === 'version_pruned') {
          setDiffState({ kind: 'pruned', message: err.message });
          return;
        }
        setDiffState({ kind: 'error', message: err instanceof ApiError ? err.message : 'Could not load the diff.' });
      });
    return () => {
      cancelled = true;
    };
  }, [slug, range, requested]);

  /** Selecting a range updates the picks and the URL together, so the exact diff is shareable. */
  const selectRange = (next: HistoryRange): void => {
    setRange(next);
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.set('from', String(next.from));
        params.set('to', String(next.to));
        return params;
      },
      { replace: true },
    );
  };

  /**
   * Additive restore (VS-4): writes a new version equal to the selected one. History is
   * never rewritten, so this is safe to repeat.
   */
  const restore = async (version: number): Promise<void> => {
    setRestoring(version);
    setError(null);
    try {
      const result = await api.restore(slug, version);
      setNotice(`Restored version ${version} as v${result.version}. History is unchanged.`);
      const seq = ++versionsSeqRef.current;
      const refreshed = await api.versions(slug);
      if (seq === versionsSeqRef.current) setVersions(refreshed.versions);
      selectRange({ from: version, to: result.version });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not restore that version.');
    } finally {
      setRestoring(null);
    }
  };

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  const rangeLabel = range ? `v${range.from} → v${range.to}` : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h1 className="font-mono text-2xl text-[var(--color-ink)]">Version history</h1>
          <p className="font-mono text-xs text-[var(--color-muted)]">
            <Link className="underline" to={`/a/${slug}`}>
              {slug}
            </Link>{' '}
            · every publish is immutable and diffable
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-sm">
          {artifact?.owned ? (
            <button
              type="button"
              onClick={() => setMaxVersionsOpen(true)}
              data-testid="history-max-versions-button"
              className="curio-control-sm inline-flex items-center border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1 font-mono text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            >
              Limit: {versions.length} / {artifact.effective_max_versions ?? DEFAULT_MAX_VERSIONS_PER_ARTIFACT} max
            </button>
          ) : null}
          <label htmlFor="from-version">From</label>
          <CurioSelect
            id="from-version"
            aria-label="From version"
            value={range !== null ? String(range.from) : ''}
            onChange={(val) => selectRange({ from: Number(val), to: range?.to ?? Number(val) })}
            options={versions.map((v) => ({ value: String(v.version), label: `v${v.version}` }))}
            placeholder={range ? `v${range.from}` : 'Select…'}
            size="sm"
            className="min-w-[4.5rem]"
          />
          <label htmlFor="to-version">To</label>
          <CurioSelect
            id="to-version"
            aria-label="To version"
            value={range !== null ? String(range.to) : ''}
            onChange={(val) => selectRange({ from: range?.from ?? Number(val), to: Number(val) })}
            options={versions.map((v) => ({ value: String(v.version), label: `v${v.version}` }))}
            placeholder={range ? `v${range.to}` : 'Select…'}
            size="sm"
            className="min-w-[4.5rem]"
          />
        </div>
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

      {artifact?.owned ? (
        <MaxVersionsDialog
          open={maxVersionsOpen}
          onOpenChange={setMaxVersionsOpen}
          slug={slug}
          title={artifact.title}
          currentVersionCount={versions.length}
          maxVersions={artifact.max_versions ?? null}
          effectiveMaxVersions={artifact.effective_max_versions ?? DEFAULT_MAX_VERSIONS_PER_ARTIFACT}
          onUpdated={(result) => {
            setArtifact((current) =>
              current
                ? {
                    ...current,
                    max_versions: result.max_versions,
                    effective_max_versions: result.effective_max_versions,
                  }
                : current,
            );
            // Only a truncation changes the stored version rows; a raise/retype needs no fetch.
            if (shouldRefreshVersionsAfterLimitUpdate(result)) {
              const seq = ++versionsSeqRef.current;
              void api
                .versions(slug)
                .then((refreshed) => {
                  if (seq !== versionsSeqRef.current) return;
                  setVersions(refreshed.versions);
                  // The previous selection may have been truncated; fall back to the latest two only then.
                  if (range && !refreshed.versions.some((v) => v.version === range.from)) {
                    const latest = refreshed.versions[0];
                    const previous = refreshed.versions[1] ?? refreshed.versions[0];
                    if (latest && previous) selectRange({ from: previous.version, to: latest.version });
                  }
                })
                .catch((err: unknown) => {
                  if (seq !== versionsSeqRef.current) return;
                  setError(err instanceof ApiError ? err.message : 'Could not refresh versions.');
                });
            }
            setNotice(
              result.truncated_versions.length > 0
                ? `Version limit updated to ${result.effective_max_versions}; removed ${result.truncated_versions.map((v) => `v${v}`).join(', ')}.`
                : `Version limit updated to ${result.effective_max_versions}.`,
            );
          }}
        />
      ) : null}

      <div className="history-table-wrap border border-[var(--color-line)] bg-[var(--color-surface)]">
        <table className="history-table w-full border-collapse text-sm">
          <caption className="sr-only">Versions of {slug}</caption>
          <thead>
            <tr className="bg-[var(--color-surface-weak)] text-left font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
              <th scope="col" className="p-2">Version</th>
              <th scope="col" className="p-2">Title</th>
              <th scope="col" className="p-2">Author</th>
              <th scope="col" className="p-2">Client</th>
              <th scope="col" className="p-2">Session</th>
              <th scope="col" className="p-2">When</th>
              <th scope="col" className="p-2">Note</th>
              <th scope="col" className="p-2">Size</th>
              <th scope="col" className="p-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {versions.map((version) => (
              <tr key={version.version} className="border-t border-[var(--color-line)]">
                <td className="p-2" data-label="Version">
                  <Link className="font-mono underline" to={`/a/${slug}/v/${version.version}`}>
                    v{version.version}
                  </Link>
                </td>
                <td className="p-2" data-label="Title">{version.title}</td>
                <td className="p-2 text-xs text-[var(--color-muted)]" data-label="Author">
                  {versionAuthorLabel(version, me.user?.email ?? null)}
                </td>
                <td className="p-2 text-xs" data-label="Client">{version.client || 'web'}</td>
                <td className="p-2 text-xs text-[var(--color-muted)]" data-label="Session">{version.session_id?.slice(0, 8) ?? '—'}</td>
                <td className="p-2 text-xs" data-label="When">{new Date(version.created_at).toLocaleString()}</td>
                <td className="p-2 text-xs" data-label="Note">{version.change_note ?? ''}</td>
                <td className="p-2 text-xs" data-label="Size">{(version.byte_size / 1024).toFixed(1)} KiB</td>
                <td className="p-2 text-right" data-label="Actions">
                  <button
                    type="button"
                    onClick={() => void restore(version.version)}
                    disabled={restoring !== null}
                    data-touch-target
                    className="border border-[var(--color-line)] px-2 py-1 text-xs hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                  >
                    {restoring === version.version ? 'Restoring…' : 'Restore'}
                  </button>
                </td>
              </tr>
            ))}
            {versions.length === 0 ? (
              <tr>
                <td colSpan={9} className="p-6 text-center text-sm text-[var(--color-muted)]">
                  No versions yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {diffState.kind === 'invalid' ? (
        <p
          className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-4 text-sm text-[var(--color-danger)]"
          role="alert"
          data-testid="history-diff-state"
          data-state="invalid"
        >
          {diffState.message}
        </p>
      ) : null}
      {diffState.kind === 'pruned' ? (
        <div
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-4 text-sm text-[var(--color-warning)]"
          role="status"
          data-testid="history-diff-state"
          data-state="pruned"
        >
          <p>{diffState.message}</p>
          <p className="mt-1">
            The requested comparison{rangeLabel ? ` ${rangeLabel}` : ''} is no longer available, so no other diff is shown in its place.
          </p>
        </div>
      ) : null}
      {diffState.kind === 'error' ? (
        <p
          className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-4 text-sm text-[var(--color-danger)]"
          role="alert"
          data-testid="history-diff-state"
          data-state="error"
        >
          {diffState.message}
        </p>
      ) : null}
      {diffState.kind === 'ready' ? (
        <div className="space-y-3" data-testid="history-diff">
          <p className="font-mono text-xs text-[var(--color-muted)]" data-testid="history-diff-range">
            Comparing {rangeLabel}
          </p>
          {diffState.files.length > 1 ? (
            <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-2 text-sm">
              {diffState.files.map((file) => (
                <div key={file.file} className="flex items-center gap-2 px-2 py-1">
                  <code className="font-mono text-xs text-[var(--color-ink)]">{file.file}</code>
                  <span className="border border-[var(--color-line)] px-2 font-mono text-xs text-[var(--color-ink-soft)]">{file.status}</span>
                </div>
              ))}
            </div>
          ) : null}
          {range !== null && range.from === range.to ? (
            <p className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-muted)]" data-testid="history-same-version">
              {versions.length < 2
                ? 'This is the only version so far. Changes will appear here after the next publish.'
                : 'Choose two different versions to compare.'}
            </p>
          ) : (
            <DiffView unified={diffState.unified} />
          )}
        </div>
      ) : null}
      {diffState.kind === 'loading' ? (
        <p className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-muted)]" data-testid="history-diff-loading">
          Loading {rangeLabel}…
        </p>
      ) : null}
      {diffState.kind === 'idle' ? (
        <p className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-muted)]">
          Choose two versions to compare.
        </p>
      ) : null}
    </div>
  );
}
