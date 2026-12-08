import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, type DependencyView, type DependenciesView } from '../lib/api';

/**
 * Declared source pins for one artifact (Inspect drawer).
 *
 * Editors declare, re-pin, and remove pins on exact versions of other artifacts; every
 * permitted reader sees whether each pinned source is still current or has changed, with a
 * link to that exact comparison. Sources the viewer cannot read are omitted by the server,
 * so this list never reveals them — not their slug, title, or count.
 */

const EMPTY_MESSAGE = 'No source pins to show.';

/** Accepts a bare slug or the `curio://slug` / `/a/slug` forms shown elsewhere in the app. */
function normalizeSourceSlug(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('curio://')) return trimmed.slice('curio://'.length).replace(/\/.*$/, '');
  if (trimmed.startsWith('/a/')) return trimmed.slice('/a/'.length).replace(/\/.*$/, '');
  return trimmed;
}

export function ArtifactDependencies({ slug }: { slug: string }) {
  const [view, setView] = useState<DependenciesView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sourceSlug, setSourceSlug] = useState('');
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<DependenciesView | null> => {
    try {
      const next = await api.dependencies(slug);
      setView(next);
      setLoadError(null);
      return next;
    } catch (err) {
      setView(null);
      setLoadError(err instanceof ApiError ? err.message : 'Could not load source pins.');
      return null;
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const pin = async (source: string, pinVersion?: number): Promise<void> => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api.declareDependency(slug, {
        source,
        ...(pinVersion === undefined ? {} : { version: pinVersion }),
      });
      setNotice(
        result.status === 'current'
          ? `Pinned ${result.source.slug} at v${result.pinned_version} (current).`
          : `Pinned ${result.source.slug} at v${result.pinned_version}; the source is now at v${result.source.current_version}.`,
      );
      await reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not pin the source.');
    } finally {
      setBusy(false);
    }
  };

  const declare = async (): Promise<void> => {
    const source = normalizeSourceSlug(sourceSlug);
    if (source === '') {
      setActionError('Enter the slug of the source artifact.');
      return;
    }
    const rawVersion = version.trim();
    if (rawVersion === '') {
      await pin(source);
      return;
    }
    const parsed = Number(rawVersion);
    if (!Number.isInteger(parsed) || parsed < 1) {
      setActionError('Version must be a positive integer, or leave it blank to pin the current version.');
      return;
    }
    await pin(source, parsed);
  };

  const remove = async (dependency: DependencyView): Promise<void> => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.removeDependency(slug, dependency.source.slug);
      setNotice(`Removed the pin on ${dependency.source.slug}.`);
      await reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not remove the pin.');
    } finally {
      setBusy(false);
    }
  };

  const isEditor = view?.can_edit === true;
  const pins = view?.dependencies ?? [];

  return (
    <section aria-labelledby="inspect-dependencies" data-testid="artifact-dependencies">
      <h3 id="inspect-dependencies" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
        Declared sources
      </h3>
      <p className="mt-1 text-xs text-[var(--color-muted)]">
        Exact versions of other artifacts this one was checked against. Only sources you can read are shown.
      </p>
      {loadError ? (
        <p className="mt-2 text-xs text-[var(--color-danger)]" role="alert">
          {loadError}
        </p>
      ) : null}
      {view && pins.length === 0 ? (
        <p className="mt-2 text-xs text-[var(--color-muted)]" data-testid="dependencies-empty">
          {EMPTY_MESSAGE}
        </p>
      ) : null}
      {pins.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {pins.map((dependency) => (
            <li
              key={dependency.id}
              className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2"
              data-testid={`dependency-${dependency.source.slug}`}
            >
              <div className="flex items-start justify-between gap-2">
                <Link
                  to={`/a/${dependency.source.slug}`}
                  className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--color-accent)] underline decoration-dotted"
                  title={dependency.source.title}
                >
                  {dependency.source.title}
                </Link>
                <span
                  data-testid="dependency-status"
                  data-status={dependency.status}
                  className={`shrink-0 border px-1.5 py-0.5 font-mono text-[11px] ${
                    dependency.status === 'current'
                      ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                      : 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                  }`}
                >
                  {dependency.status === 'current' ? `Current · v${dependency.pinned_version}` : 'Source has changed'}
                </span>
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-[var(--color-muted)]">
                curio://{dependency.source.slug} · pinned v{dependency.pinned_version}
                {dependency.status === 'changed' ? ` · now v${dependency.source.current_version}` : ''}
              </p>
              {dependency.pinned_version_retained ? null : (
                <p className="mt-1 text-[11px] text-[var(--color-warning)]">
                  v{dependency.pinned_version} is no longer retained by the source's version limit.
                </p>
              )}
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                {dependency.diff_url ? (
                  <Link
                    to={dependency.diff_url}
                    data-testid="dependency-diff-link"
                    className="font-mono text-xs text-[var(--color-accent)] underline decoration-dotted"
                  >
                    Compare v{dependency.pinned_version} → v{dependency.source.current_version}
                  </Link>
                ) : null}
                {isEditor ? (
                  <>
                    {dependency.status === 'changed' ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void pin(dependency.source.slug)}
                        data-testid="dependency-repin"
                        className="border border-[var(--color-line)] px-2 py-0.5 text-[11px] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                      >
                        Re-pin to v{dependency.source.current_version}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void remove(dependency)}
                      data-testid="dependency-remove"
                      aria-label={`Remove pin on ${dependency.source.slug}`}
                      className="border border-[var(--color-line)] px-2 py-0.5 text-[11px] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {notice ? (
        <p className="mt-2 text-xs text-[var(--color-success)]" role="status">
          {notice}
        </p>
      ) : null}
      {actionError ? (
        <p className="mt-2 text-xs text-[var(--color-danger)]" role="alert">
          {actionError}
        </p>
      ) : null}
      {isEditor ? (
        <form
          className="mt-2 space-y-2"
          data-testid="dependency-form"
          onSubmit={(event) => {
            event.preventDefault();
            void declare();
          }}
        >
          <label className="block text-xs font-medium" htmlFor="dependency-source">
            Source artifact
          </label>
          <input
            id="dependency-source"
            value={sourceSlug}
            onChange={(event) => setSourceSlug(event.target.value)}
            placeholder="quiet-harbor-4f2a or curio://quiet-harbor-4f2a"
            autoComplete="off"
            spellCheck={false}
            data-testid="dependency-source-input"
            className="w-full border border-[var(--color-line-strong)] px-2 py-1 font-mono text-xs"
          />
          <label className="block text-xs font-medium" htmlFor="dependency-version">
            Version (optional)
          </label>
          <input
            id="dependency-version"
            type="number"
            min={1}
            value={version}
            onChange={(event) => setVersion(event.target.value)}
            placeholder="current"
            data-testid="dependency-version-input"
            className="w-28 border border-[var(--color-line-strong)] px-2 py-1 font-mono text-xs"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busy}
              data-testid="dependency-add"
              className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2.5 py-1 text-xs font-medium text-[var(--color-ink-inverted)] disabled:opacity-50"
            >
              {busy ? 'Pinning…' : 'Pin source'}
            </button>
            {view ? (
              <span className="font-mono text-[11px] text-[var(--color-muted)]">
                {pins.length} of {view.limit} pins
              </span>
            ) : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
