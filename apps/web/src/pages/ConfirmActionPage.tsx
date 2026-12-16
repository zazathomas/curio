import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { z } from 'zod';
import { api, ApiError, type MeResponse, type PendingConfirmation } from '../lib/api';
import { ErrorPage } from '../components/ErrorPage';
import { SkeletonConfirmationCard } from '../components/Skeleton';

export interface ConfirmActionPageProps {
  me: MeResponse | null;
}

/**
 * The authoritative additions recorded with a queued action. The server sends this beside the
 * payload so the owner sees exactly what approval will add instead of parsing free text or
 * inferring it from the artifact's current state.
 */
const privilegeChangeSchema = z.object({
  kind: z.string(),
  changes_access: z.boolean(),
  added_capabilities: z.array(z.enum(['downloads', 'storage', 'ai.complete', 'connectors'])),
  added_connector_tools: z.array(z.string()),
  added_connector_tools_known: z.boolean(),
  declared_connector_tools: z.array(z.string()),
  grants: z.array(
    z.object({
      principal: z.string(),
      principal_kind: z.enum(['email', 'group']),
      role: z.enum(['owner', 'editor', 'co_owner', 'contributor', 'viewer']),
    }),
  ),
  truncated: z.boolean(),
});

type PrivilegeChange = z.infer<typeof privilegeChangeSchema>;

function readPrivilegeChange(confirmation: PendingConfirmation): PrivilegeChange | null {
  const parsed = z.object({ privilege_changes: privilegeChangeSchema }).safeParse(confirmation);
  return parsed.success ? parsed.data.privilege_changes : null;
}

/** Cookie-less plugin identities must echo the confirmation code; browser sessions may omit it. */
export function confirmationCodeRequired(me: MeResponse | null): boolean {
  return me?.auth_source === 'plugin';
}

/**
 * Server-side confirmation page (HL-2): approve or deny a queued agent action.
 *
 * The decision banner, the already-resolved notice, the expired notice, and the decision form
 * are mutually exclusive. A decision taken in this view is the outcome and wins over the
 * resolved state the refetch reports, so "Denied. Nothing was changed." never stacks on top of
 * "This request was already denied." Only a visit that finds the confirmation already resolved
 * (a reload, or a link opened later) shows the "already" notice and hides the controls.
 */
export function ConfirmActionPage({ me }: ConfirmActionPageProps) {
  const params = useParams<{ id: string }>();
  const id = params.id ?? '';
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null);
  // Initial load failures only; these render the full-page ErrorPage.
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  // The decision just submitted in this view ("Denied. Nothing was changed." / "Approved. …").
  const [result, setResult] = useState<string | null>(null);
  // A failed decide() request, shown inline so the card and the code input stay usable.
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Client clock for the expiry countdown; a single timeout flips this when expires_at passes.
  const [now, setNow] = useState(() => Date.now());
  // AUTH-6/HL-2: under cookie-less gateway/plugin sign-in the browser must echo the
  // human-readable code, so a local agent cannot approve its own queued action.
  const [code, setCode] = useState('');
  const needsCode = confirmationCodeRequired(me);
  // The confirmation currently on screen. A decision that settles after the route has moved on
  // to another confirmation is dropped instead of being reported against the wrong one.
  const activeIdRef = useRef(id);

  useEffect(() => {
    // Another confirmation (or a changed session) starts from a clean slate: no decision
    // result, typed code, or error carries over from the previous /confirm/:id.
    setConfirmation(null);
    setResult(null);
    setActionError(null);
    setError(null);
    setErrorStatus(null);
    setCode('');
    setBusy(false);
    setNow(Date.now());
    activeIdRef.current = id;
    if (!id || !me?.authenticated) return;
    let cancelled = false;
    api
      .confirmation(id)
      .then((loaded) => {
        if (!cancelled) setConfirmation(loaded);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? err.message : 'Could not load the confirmation.');
        setErrorStatus(err instanceof ApiError ? err.status : 403);
      });
    return () => {
      cancelled = true;
    };
  }, [id, me?.authenticated]);

  // Flip the expired notice exactly when the open confirmation passes expires_at.
  useEffect(() => {
    if (!confirmation || confirmation.resolved_at !== null) return;
    const remaining = confirmation.expires_at - Date.now();
    if (remaining <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [confirmation]);

  const decide = async (decision: 'approve' | 'deny'): Promise<void> => {
    setBusy(true);
    setActionError(null);
    try {
      const response = await api.decideConfirmation(id, decision, code.trim() || undefined);
      if (activeIdRef.current !== id) return;
      setResult(
        decision === 'approve'
          ? `Approved. ${typeof response.summary === 'string' ? response.summary : 'The action was executed.'}`
          : 'Denied. Nothing was changed.',
      );
      setConfirmation((current) =>
        current
          ? { ...current, resolved_at: Date.now(), resolution: decision === 'approve' ? 'approved' : 'denied' }
          : current,
      );
      // Best-effort refresh: a transient refetch failure must never turn a recorded decision
      // into an error, so the local state updated above is kept when this request fails.
      try {
        const refreshed = await api.confirmation(id);
        if (activeIdRef.current !== id) return;
        setConfirmation(refreshed);
      } catch {
        // Keep the locally recorded resolution.
      }
    } catch (err) {
      if (activeIdRef.current !== id) return;
      setActionError(err instanceof ApiError ? err.message : 'Could not record your decision.');
    } finally {
      if (activeIdRef.current === id) setBusy(false);
    }
  };

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  if (error) {
    const status =
      errorStatus === 404
        ? 404
        : errorStatus === 429
          ? 429
          : errorStatus !== null && (errorStatus >= 500 || errorStatus === 0)
            ? 500
            : 403;
    return (
      <ErrorPage
        status={status}
        authenticated={Boolean(me?.authenticated)}
        detail={error}
        onRetry={status === 429 || status === 500 ? () => window.location.reload() : undefined}
      />
    );
  }

  if (!confirmation) {
    return <SkeletonConfirmationCard />;
  }

  const expired = confirmation.expires_at <= now;
  const resolved = confirmation.resolved_at !== null;
  const privilegeChange = readPrivilegeChange(confirmation);
  // Server enforcement is unchanged; the disabled buttons make a required-but-empty code clear.
  const missingRequiredCode = needsCode && code.trim().length === 0;

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <h1 className="font-mono text-2xl text-[var(--color-ink)]">Confirm agent action</h1>
      <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5 text-sm">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt className="text-[var(--color-muted)]">Action</dt>
          <dd className="font-medium">{confirmation.summary}</dd>
          <dt className="text-[var(--color-muted)]">Kind</dt>
          <dd>
            <code>{confirmation.kind}</code>
          </dd>
          {confirmation.artifact_slug ? (
            <>
              <dt className="text-[var(--color-muted)]">Artifact</dt>
              <dd>
                <Link className="underline" to={`/a/${confirmation.artifact_slug}`}>
                  {confirmation.artifact_title ?? confirmation.artifact_slug}
                </Link>
              </dd>
            </>
          ) : null}
          <dt className="text-[var(--color-muted)]">Requested by</dt>
          <dd>
            {confirmation.requester_email ?? 'unknown'}
            {confirmation.token_name ? ` via token “${confirmation.token_name}”` : ''}
          </dd>
          <dt className="text-[var(--color-muted)]">Code</dt>
          <dd>
            <code className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono" data-testid="confirmation-code">{confirmation.code}</code>
          </dd>
          <dt className="text-[var(--color-muted)]">Expires</dt>
          <dd>{new Date(confirmation.expires_at).toLocaleString()}</dd>
          <dt className="text-[var(--color-muted)]">Payload</dt>
          <dd className="min-w-0">
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2 font-mono text-xs text-[var(--color-ink)]">
              {JSON.stringify(confirmation.payload, null, 2)}
            </pre>
          </dd>
        </dl>
      </div>

      <section
        className="border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm"
        aria-labelledby="confirmation-permissions-heading"
        data-testid="confirmation-privilege-changes"
      >
        <h2
          id="confirmation-permissions-heading"
          className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
        >
          Permission changes · exact queued change
        </h2>
        {privilegeChange === null ? (
          <p className="mt-1 text-xs text-[var(--color-muted)]">
            This request carries no structured permission changes. Approving runs exactly the action described above.
          </p>
        ) : (
          <div className="mt-1 space-y-2 text-xs text-[var(--color-ink-soft)]">
            {privilegeChange.added_capabilities.length > 0 ? (
              <div data-testid="confirmation-added-capabilities">
                <p className="font-medium text-[var(--color-ink)]">Adds capabilities</p>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                  {privilegeChange.added_capabilities.map((capability) => (
                    <li key={capability}>
                      <code>{capability}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {privilegeChange.added_connector_tools.length > 0 ? (
              <div data-testid="confirmation-added-connector-tools">
                <p className="font-medium text-[var(--color-ink)]">Adds connector tools</p>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                  {privilegeChange.added_connector_tools.map((tool) => (
                    <li key={tool} className="break-words">
                      <code>{tool}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : !privilegeChange.added_connector_tools_known && privilegeChange.declared_connector_tools.length > 0 ? (
              <div data-testid="confirmation-connector-tools-legacy" className="text-[var(--color-warning)]">
                <p className="font-medium">Connector tools · older request</p>
                <p>
                  The exact additions were not recorded when this request was queued. It declares:{' '}
                  {privilegeChange.declared_connector_tools.map((tool) => (
                    <code key={tool} className="mr-1 break-all">{tool}</code>
                  ))}
                </p>
              </div>
            ) : null}
            {privilegeChange.grants.length > 0 ? (
              <div data-testid="confirmation-added-grants">
                <p className="font-medium text-[var(--color-ink)]">Adds access</p>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                  {privilegeChange.grants.map((grant) => (
                    <li key={`${grant.principal_kind}:${grant.principal}`}>
                      {grant.principal}
                      {grant.principal_kind === 'group' ? ' (group)' : ''} as <code>{grant.role}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {privilegeChange.kind === 'public_link' ? (
              <p data-testid="confirmation-public-link">Enables a public link for anonymous viewers.</p>
            ) : null}
            {privilegeChange.kind === 'delete' ? (
              <p data-testid="confirmation-delete">Removes the artifact and the access to it.</p>
            ) : null}
            {!privilegeChange.changes_access ? (
              <p data-testid="confirmation-no-access-change">No permissions are added or changed by this action.</p>
            ) : null}
            {privilegeChange.truncated ? (
              <p className="text-[var(--color-warning)]">Only the first additions are shown; the queued change is larger.</p>
            ) : null}
            <p className="text-[var(--color-muted)]">
              These are the exact additions recorded when the request was queued. Approving applies them once; denying
              changes nothing.
            </p>
          </div>
        )}
      </section>

      {/* Exactly one of these branches renders: a decision just taken here is the outcome, so
          the "already resolved" notice the refetch would justify never appears beside it. */}
      {result ? (
        <p className="border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]" role="status">
          {result}
        </p>
      ) : resolved ? (
        <p className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-sm">
          This request was already {confirmation.resolution}.
        </p>
      ) : expired ? (
        <p className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]">
          This request expired. The agent must ask again.
        </p>
      ) : (
        <div className="space-y-3">
          <label className="block text-sm font-medium" htmlFor="confirmation-code-input">
            Confirmation code
            <input
              id="confirmation-code-input"
              data-testid="confirmation-code-input"
              value={code}
              onChange={(event) => setCode(event.target.value.toUpperCase())}
              placeholder={confirmation.code}
              autoComplete="off"
              className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-2 font-mono text-sm text-[var(--color-ink)]"
            />
          </label>
          <p className="text-xs text-[var(--color-muted)]">
            {needsCode
              ? 'Required for gateway/plugin sign-in: type the code above to prove a human is approving or denying in this browser.'
              : 'Optional for browser sessions. Enter the code shown above to approve or deny.'}
          </p>
          {actionError ? (
            <p
              className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
              role="alert"
              data-testid="confirmation-action-error"
            >
              {actionError}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || missingRequiredCode}
              onClick={() => void decide('approve')}
              className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
            >
              Approve
            </button>
            <button
              type="button"
              disabled={busy || missingRequiredCode}
              onClick={() => void decide('deny')}
              className="border border-[var(--color-line)] px-4 py-2 text-sm font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
            >
              Deny
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
