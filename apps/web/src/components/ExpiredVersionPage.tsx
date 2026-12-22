import { Link } from 'react-router-dom';
import type { ExpiredVersionDetail } from '../lib/viewerLoad';

export interface ExpiredVersionPageProps {
  slug: string;
  detail: ExpiredVersionDetail;
  authenticated?: boolean;
}

/**
 * Rendered when `/a/:slug/v/:n` asks for a version the retention window has already removed.
 * It explains the retention window and links to the live artifact; it never repaints the
 * current version in place of the pinned one.
 */
export function ExpiredVersionPage({
  slug,
  detail,
  authenticated = false,
}: ExpiredVersionPageProps) {
  const { requestedVersion, currentVersion, retentionLimit } = detail;
  const livePath = `/a/${encodeURIComponent(slug)}`;
  const retention =
    retentionLimit === 1
      ? 'Curio keeps only the most recent version of this artifact.'
      : `Curio keeps the ${retentionLimit} most recent versions of this artifact.`;
  const body = `${retention} Version ${requestedVersion} has been removed. The current version is v${currentVersion}.`;

  return (
    <section
      role="region"
      aria-label="Expired version"
      data-testid="expired-version-page"
      className="curio-error-stage relative flex min-h-[clamp(420px,60vh,680px)] w-full flex-1 flex-col items-center justify-center gap-6 border border-[var(--color-line)] px-6 py-16 text-center sm:px-10 lg:px-16"
    >
      <div className="max-w-[34rem]">
        <h1 className="font-mono text-[clamp(18px,1.25vw_+_8px,26px)] leading-snug tracking-[-0.02em] text-[var(--color-ink)]">
          Version {requestedVersion} is no longer available
        </h1>
        <p className="mt-3 text-[clamp(14px,0.9vw,16px)] leading-relaxed text-[var(--color-muted)]">
          {body}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2">
        <Link to={livePath} className="btn btn-primary">
          Open v{currentVersion}
        </Link>
        {authenticated ? (
          <Link to={`${livePath}/history`} className="btn btn-soft">
            Version history
          </Link>
        ) : null}
        <Link to="/" className="btn btn-ghost">
          Library
        </Link>
      </div>
    </section>
  );
}
