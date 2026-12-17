import { Fragment } from 'react';

/**
 * Loading skeletons (UI-UX U1 + OpenCode D3): hairline-bordered sharp placeholder
 * blocks with a subtle pulse, disabled under prefers-reduced-motion.
 *
 * Page-level skeletons replace the bare "Loading…" flash while a route chunk or its
 * data loads. Each keeps a `role="status"` region with hidden "Loading…" text for
 * assistive tech; the visual blocks themselves are `aria-hidden`.
 */

export function SkeletonCard() {
  return (
    <div
      className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-line)] bg-[var(--color-surface)]"
      aria-hidden="true"
      data-testid="skeleton-card"
    >
      <div className="skeleton aspect-[1.85/1] w-full" />
      <div className="space-y-2.5 px-3.5 py-3">
        <div className="skeleton h-4 w-3/4" />
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <div className="skeleton h-4 w-14" />
            <div className="skeleton h-3 w-16" />
          </div>
          <div className="flex items-center gap-1">
            <div className="skeleton h-5 w-5" />
            <div className="skeleton h-5 w-5" />
          </div>
        </div>
      </div>
    </div>
  );
}

export function SkeletonRow() {
  return (
    <div className="flex items-center gap-3 px-4 py-3" aria-hidden="true" data-testid="skeleton-row">
      <div className="skeleton h-9 w-9" />
      <div className="flex-1 space-y-2">
        <div className="skeleton h-4 w-1/3" />
        <div className="skeleton h-3 w-1/2" />
      </div>
      <div className="skeleton h-5 w-16" />
    </div>
  );
}

export function SkeletonCanvas() {
  return (
    <div className="space-y-3" aria-hidden="true" data-testid="skeleton-canvas">
      <div className="skeleton h-8 w-1/2" />
      <div className="skeleton h-4 w-1/4" />
      <div className="skeleton h-64 w-full" />
    </div>
  );
}

/** Page title + subtitle block shared by every page skeleton. */
function SkeletonPageHeader({ titleWidth, subtitleWidth }: { titleWidth: string; subtitleWidth: string }) {
  return (
    <div>
      <div className={`skeleton h-6 max-w-full ${titleWidth}`} />
      <div className={`skeleton mt-3 h-4 max-w-full ${subtitleWidth}`} />
    </div>
  );
}

export interface SkeletonPageProps {
  /** Number of list rows to stub out below the summary card. */
  rows?: number;
}

/** Generic route `<Suspense>` fallback: page header, a summary card, and list rows. */
export function SkeletonPage({ rows = 4 }: SkeletonPageProps = {}) {
  return (
    <div className="space-y-6" role="status" data-testid="skeleton-page">
      <span className="sr-only">Loading…</span>
      <div aria-hidden="true" className="space-y-6">
        <SkeletonPageHeader titleWidth="w-64" subtitleWidth="w-96" />
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5">
          <div className="skeleton h-5 w-40" />
          <div className="mt-3 space-y-2">
            <div className="skeleton h-3 w-full" />
            <div className="skeleton h-3 w-5/6" />
            <div className="skeleton h-3 w-2/3" />
          </div>
        </div>
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
          {Array.from({ length: rows }, (_, index) => (
            <SkeletonRow key={index} />
          ))}
        </div>
      </div>
    </div>
  );
}

/** Mirrors the operator panel: four KPI cells, the policy card, and audit log rows. */
export function SkeletonAdminPage() {
  return (
    <div className="space-y-6" role="status" data-testid="skeleton-admin-page">
      <span className="sr-only">Loading…</span>
      <div aria-hidden="true" className="space-y-6">
        <SkeletonPageHeader titleWidth="w-48" subtitleWidth="w-[28rem]" />

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="skeleton-kpi-strip">
          {['w-24', 'w-28', 'w-32', 'w-20'].map((labelWidth) => (
            <div key={labelWidth} className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
              <div className={`skeleton h-3 ${labelWidth}`} />
              <div className="skeleton mt-2 h-6 w-32" />
            </div>
          ))}
        </div>

        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5">
          <div className="skeleton h-5 w-20" />
          <div className="skeleton mt-2 h-3 w-3/4" />
          <div className="mt-4 space-y-3">
            {['w-1/3', 'w-2/5', 'w-1/4'].map((labelWidth) => (
              <div key={labelWidth} className="flex items-start gap-2">
                <div className="skeleton h-4 w-4 shrink-0" />
                <div className="flex-1 space-y-1.5">
                  <div className={`skeleton h-4 ${labelWidth}`} />
                  <div className="skeleton h-3 w-2/3" />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5">
          <div className="flex items-center gap-2">
            <div className="skeleton h-5 w-24" />
            <div className="skeleton h-7 w-28" />
            <div className="skeleton h-7 w-28" />
          </div>
          <div className="mt-4 space-y-3">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="flex items-center gap-4">
                <div className="skeleton h-3 w-20" />
                <div className="skeleton h-3 w-36" />
                <div className="skeleton h-3 w-40" />
                <div className="skeleton h-3 flex-1" />
                <div className="skeleton h-3 w-24" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Mirrors `/confirm/:id`: a key/value card with a payload block and two actions. */
export function SkeletonConfirmationCard() {
  const fields: Array<[labelWidth: string, valueWidth: string]> = [
    ['w-20', 'w-64'],
    ['w-12', 'w-24'],
    ['w-16', 'w-48'],
    ['w-24', 'w-56'],
    ['w-12', 'w-20'],
    ['w-14', 'w-36'],
  ];

  return (
    <div className="mx-auto max-w-xl space-y-4" role="status" data-testid="skeleton-confirmation-card">
      <span className="sr-only">Loading…</span>
      <div aria-hidden="true" className="space-y-4">
        <div className="skeleton h-6 w-72 max-w-full" />
        <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-3">
            {fields.map(([labelWidth, valueWidth], index) => (
              <Fragment key={index}>
                <dt className={`skeleton h-4 ${labelWidth}`} />
                <dd className={`skeleton h-4 ${valueWidth}`} />
              </Fragment>
            ))}
          </dl>
          <div className="skeleton mt-4 h-24 w-full" />
        </div>
        <div className="flex gap-2">
          <div className="skeleton h-9 w-24" />
          <div className="skeleton h-9 w-20" />
        </div>
      </div>
    </div>
  );
}
