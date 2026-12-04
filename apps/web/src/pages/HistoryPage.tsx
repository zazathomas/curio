import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, type ArtifactView, type MeResponse, type VersionView } from '../lib/api';
import { DiffView } from '../components/DiffView';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect } from '../components/CurioSelect';
import { MaxVersionsDialog } from '../components/MaxVersionsDialog';

export interface HistoryPageProps {
  me: MeResponse | null;
}

/** Version history with unified and side-by-side diffs (VS-4). */
export function HistoryPage({ me }: HistoryPageProps) {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? '';
  const [artifact, setArtifact] = useState<ArtifactView | null>(null);
  const [maxVersionsOpen, setMaxVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<VersionView[]>([]);
  const [from, setFrom] = useState<number | null>(null);
  const [to, setTo] = useState<number | null>(null);
  const [diff, setDiff] = useState<{ unified: string; files: { file: string; patch: string; status: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);

  useEffect(() => {
    if (!slug) return;
    Promise.all([api.versions(slug), api.getArtifact(slug).catch(() => null)])
      .then(([result, art]) => {
        setVersions(result.versions);
        if (art) setArtifact(art);
        const latest = result.versions[0];
        const previous = result.versions[1] ?? result.versions[0];
        if (latest && previous) {
          setFrom(previous.version);
          setTo(latest.version);
        }
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Could not load versions.'));
  }, [slug]);

  useEffect(() => {
    if (!slug || from === null || to === null) return;
    let cancelled = false;
    api
      .diff(slug, from, to)
      .then((result) => {
        if (!cancelled) setDiff({ unified: result.unified, files: result.files });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Could not load the diff.');
      });
    return () => {
      cancelled = true;
    };
  }, [slug, from, to]);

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
      const refreshed = await api.versions(slug);
      setVersions(refreshed.versions);
      setFrom(version);
      setTo(result.version);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not restore that version.');
    } finally {
      setRestoring(null);
    }
  };

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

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
              className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            >
              Limit: {versions.length} / {artifact.effective_max_versions ?? 5} max
            </button>
          ) : null}
          <label htmlFor="from-version">From</label>
          <CurioSelect
            id="from-version"
            aria-label="From version"
            value={from !== null ? String(from) : ''}
            onChange={(val) => setFrom(Number(val))}
            options={versions.map((v) => ({ value: String(v.version), label: `v${v.version}` }))}
            className="min-w-[4.5rem]"
          />
          <label htmlFor="to-version">To</label>
          <CurioSelect
            id="to-version"
            aria-label="To version"
            value={to !== null ? String(to) : ''}
            onChange={(val) => setTo(Number(val))}
            options={versions.map((v) => ({ value: String(v.version), label: `v${v.version}` }))}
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
          effectiveMaxVersions={artifact.effective_max_versions ?? 5}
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
            void api.versions(slug).then((refreshed) => {
              setVersions(refreshed.versions);
              const latest = refreshed.versions[0];
              const previous = refreshed.versions[1] ?? refreshed.versions[0];
              if (latest && previous) {
                setFrom(previous.version);
                setTo(latest.version);
              }
            });
            setNotice(
              result.truncated_versions.length > 0
                ? `Version limit updated to ${result.effective_max_versions}; removed ${result.truncated_versions.map((v) => `v${v}`).join(', ')}.`
                : `Version limit updated to ${result.effective_max_versions}.`,
            );
          }}
        />
      ) : null}

      <div className="overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface)]">
        <table className="w-full border-collapse text-sm">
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
                <td className="p-2">
                  <Link className="font-mono underline" to={`/a/${slug}/v/${version.version}`}>
                    v{version.version}
                  </Link>
                </td>
                <td className="p-2">{version.title}</td>
                <td className="p-2 text-xs text-[var(--color-muted)]">{version.author_id?.slice(0, 8) ?? '—'}</td>
                <td className="p-2 text-xs">{version.client || 'web'}</td>
                <td className="p-2 text-xs text-[var(--color-muted)]">{version.session_id?.slice(0, 8) ?? '—'}</td>
                <td className="p-2 text-xs">{new Date(version.created_at).toLocaleString()}</td>
                <td className="p-2 text-xs">{version.change_note ?? ''}</td>
                <td className="p-2 text-xs">{(version.byte_size / 1024).toFixed(1)} KiB</td>
                <td className="p-2 text-right">
                  <button
                    type="button"
                    onClick={() => void restore(version.version)}
                    disabled={restoring !== null}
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

      {diff ? (
        <div className="space-y-3">
          {diff.files.length > 1 ? (
            <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-2 text-sm">
              {diff.files.map((file) => (
                <div key={file.file} className="flex items-center gap-2 px-2 py-1">
                  <code className="font-mono text-xs text-[var(--color-ink)]">{file.file}</code>
                  <span className="border border-[var(--color-line)] px-2 font-mono text-xs text-[var(--color-ink-soft)]">{file.status}</span>
                </div>
              ))}
            </div>
          ) : null}
          <DiffView unified={diff.unified} />
        </div>
      ) : (
        <p className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-muted)]">
          Choose two versions to compare.
        </p>
      )}
    </div>
  );
}
