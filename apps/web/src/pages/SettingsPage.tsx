import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { api, ApiError, type ConnectedAgentView, type MeResponse, type SessionSummary, type TokenSummary } from '../lib/api';
import { MAX_ARTIFACT_SCOPE, parseArtifactScopeInput } from '../lib/artifactScope';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect } from '../components/CurioSelect';
import { listAiConsents, listStorageConsents, revokeAiConsent, revokeStorageConsent } from '../lib/bridge';
import { copyToClipboard } from '../lib/handoff';
import { useTheme, type ThemePreference } from '../lib/theme';

/** UI-UX U6: radio-card options for the Appearance section. */
const THEME_OPTIONS: { value: ThemePreference; label: string; description: string; icon: string }[] = [
  { value: 'system', label: 'System', description: 'Follows your OS light/dark setting.', icon: '🖥' },
  { value: 'light', label: 'Light', description: 'Bright surfaces, high readability.', icon: '☀' },
  { value: 'dark', label: 'Dark', description: 'Dimmed surfaces for low light.', icon: '☾' },
  { value: 'high-contrast', label: 'High contrast', description: 'Maximum contrast, bold borders.', icon: '◑' },
];

export interface SettingsPageProps {
  me: MeResponse | null;
}

const ALL_SCOPES = [
  'curio:read',
  'curio:write',
  'curio:export',
  'curio:comment',
  'curio:share',
  'curio:delete',
  'curio:storage_write',
  'admin',
];

/** Settings (WEB-6): API tokens, sessions, verified email aliases. */
export function SettingsPage({ me }: SettingsPageProps) {
  /* UI-UX U6: appearance preference (persisted via useTheme → localStorage). */
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const [tokens, setTokens] = useState<TokenSummary[]>([]);
  const [connectedAgents, setConnectedAgents] = useState<ConnectedAgentView[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [aliases, setAliases] = useState<{ email: string; verified_at: number }[]>([]);
  const [primary, setPrimary] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['curio:read', 'curio:write', 'curio:export']);
  const [expiresAt, setExpiresAt] = useState('');
  // AI-3: optional artifact-scoped sub-token; slugs, curio:// URIs, or artifact URLs.
  const [artifactScopeText, setArtifactScopeText] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [aliasEmail, setAliasEmail] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // RT-4/WEB-6: every saved (browser, artifact, version) capability approval.
  const [approvals, setApprovals] = useState<{ slug: string; version: number; capability: string }[]>([]);
  // EM-2/WEB-6: opt-in comment notification emails.
  const [commentNotifications, setCommentNotifications] = useState(false);
  const [preferenceState, setPreferenceState] = useState<'idle' | 'saving'>('idle');
  const [bulkScope, setBulkScope] = useState<'mine' | 'shared'>('mine');
  const [bulkState, setBulkState] = useState<'idle' | 'running'>('idle');
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);
  const [revokingAll, setRevokingAll] = useState(false);
  // Single token / session revokes go through a Radix confirmation dialog first.
  const [pendingRevokeToken, setPendingRevokeToken] = useState<TokenSummary | null>(null);
  const [pendingRevokeSession, setPendingRevokeSession] = useState<SessionSummary | null>(null);
  const [revokingItem, setRevokingItem] = useState(false);

  const refresh = async (): Promise<void> => {
    try {
      const [tokenResult, sessionResult, aliasResult, agentResult] = await Promise.all([
        api.tokens(),
        api.sessions(),
        api.aliases(),
        api.agents().catch(() => ({ agents: [] })),
      ]);
      setTokens(tokenResult.tokens);
      setConnectedAgents(agentResult.agents);
      setSessions(sessionResult.sessions);
      setAliases(aliasResult.aliases);
      setPrimary(aliasResult.primary);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setError('Could not load settings.');
    }
  };

  useEffect(() => {
    if (me?.authenticated) void refresh();
  }, [me?.authenticated]);

  /** Storage and ai.complete approvals both bind to (browser, artifact, version). */
  const loadApprovals = (): void => {
    setApprovals([
      ...listStorageConsents().map((entry) => ({ ...entry, capability: 'storage' })),
      ...listAiConsents().map((entry) => ({ ...entry, capability: 'ai.complete' })),
    ].sort(
      (a, b) =>
        a.slug.localeCompare(b.slug) ||
        a.version - b.version ||
        a.capability.localeCompare(b.capability),
    ));
  };

  // Capability approvals live in this browser only (RT-4, WEB-6).
  useEffect(() => {
    if (!me?.authenticated) return;
    loadApprovals();
  }, [me?.authenticated]);

  // The copy confirmation resets whenever a different secret is minted (or dismissed),
  // and fades back to "Copy" shortly after the user clicks it.
  useEffect(() => {
    setCopiedToken(false);
  }, [newToken]);

  useEffect(() => {
    if (!copiedToken) return;
    const timer = window.setTimeout(() => setCopiedToken(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedToken]);

  // EM-2: notification preferences are account state, not browser state.
  useEffect(() => {
    if (!me?.authenticated) return;
    let cancelled = false;
    api
      .preferences()
      .then((prefs) => {
        if (!cancelled) setCommentNotifications(prefs.comment_notifications);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [me?.authenticated]);

  const toggleCommentNotifications = async (enabled: boolean): Promise<void> => {
    setPreferenceState('saving');
    setError(null);
    const previous = commentNotifications;
    setCommentNotifications(enabled);
    try {
      const prefs = await api.updatePreferences({ comment_notifications: enabled });
      setCommentNotifications(prefs.comment_notifications);
      setNotice(
        prefs.comment_notifications
          ? 'Comment notification emails are on.'
          : 'Comment notification emails are off.',
      );
    } catch (err) {
      setCommentNotifications(previous);
      setError(err instanceof ApiError ? err.message : 'Could not save the notification preference.');
    } finally {
      setPreferenceState('idle');
    }
  };

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  const createToken = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const artifactScope = parseArtifactScopeInput(artifactScopeText);
    if (artifactScope.invalid.length > 0) {
      setError(
        `Artifact references must be slugs like "quiet-harbor-4f2a", curio:// URIs, or artifact URLs. Not recognised: ${artifactScope.invalid
          .slice(0, 3)
          .join(', ')}${artifactScope.invalid.length > 3 ? ', …' : ''}.`,
      );
      return;
    }
    if (artifactScope.slugs.length > MAX_ARTIFACT_SCOPE) {
      setError(`A token can be limited to at most ${MAX_ARTIFACT_SCOPE} artifacts (you listed ${artifactScope.slugs.length}).`);
      return;
    }
    try {
      const result = await api.createToken({
        name: name.trim() || 'agent token',
        scopes,
        ...(expiresAt ? { expires_at: new Date(`${expiresAt}T23:59:59`).toISOString() } : {}),
        ...(artifactScope.slugs.length > 0 ? { artifact_scope: artifactScope.slugs } : {}),
      });
      setNewToken(result.token);
      setName('');
      setArtifactScopeText('');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the token.');
    }
  };

  const confirmRevokeToken = async (): Promise<void> => {
    if (!pendingRevokeToken) return;
    setRevokingItem(true);
    setError(null);
    setConfirmRevokeAll(false);
    try {
      await api.revokeToken(pendingRevokeToken.id);
      setPendingRevokeToken(null);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not revoke the token.');
    } finally {
      setRevokingItem(false);
    }
  };

  const revokeAllActiveTokens = async (): Promise<void> => {
    setRevokingAll(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.revokeAllTokens('active');
      setConfirmRevokeAll(false);
      setNotice(`Revoked ${result.revoked} API token${result.revoked === 1 ? '' : 's'}.`);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not revoke all tokens.');
    } finally {
      setRevokingAll(false);
    }
  };

  const now = Date.now();
  const activeTokens = tokens.filter(
    (token) => !token.revoked_at && !(token.expires_at && token.expires_at <= now),
  );
  // Live sessions only (WEB-6): the server already filters, this guards stale responses.
  // Local and plugin auth have no session row, so the server synthesizes `current-local`
  // with `expires_at === now`; honouring `active` keeps the current browser listed instead
  // of hiding it behind an expiry comparison that loses to clock skew by a few milliseconds.
  const activeSessions = sessions.filter(
    (session) => !session.revoked_at && (session.active || session.expires_at > now),
  );
  // AUTH-3: label the sign-in path so a user can spot a session that did not come through SSO.
  const authMethodLabel = (method: SessionSummary['auth_method']): string => {
    switch (method) {
      case 'magic_link':
        return 'Email link';
      case 'oidc':
        return 'Single sign-on';
      case 'plugin':
        return 'Identity plugin';
      case 'local':
        return 'Local sign-in';
      default:
        return 'Unknown sign-in';
    }
  };

  const confirmRevokeSession = async (): Promise<void> => {
    if (!pendingRevokeSession) return;
    setRevokingItem(true);
    setError(null);
    try {
      await api.revokeSession(pendingRevokeSession.id);
      setPendingRevokeSession(null);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not revoke the session.');
    } finally {
      setRevokingItem(false);
    }
  };

  const addAlias = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    try {
      await api.addAlias(aliasEmail.trim().toLowerCase());
      setNotice('Verification link sent. Open it to attach the alias to your account.');
      setAliasEmail('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the alias.');
    }
  };

  return (
    <div className="space-y-6">
      <h1 className="font-mono text-2xl text-[var(--color-ink)]">Settings</h1>
      {me?.auth_source === 'plugin' ? (
        <p
          className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-sm"
          data-testid="identity-provider-badge"
        >
          <span className="font-medium">External identity</span> — signed in via{' '}
          <code>{me.via === 'agent' ? 'gateway (MCP)' : 'gateway/plugin'}</code>. Curio keeps its own
          roles, grants, and audit trail; your provider owns the password.
        </p>
      ) : null}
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

      {/* UI-UX U6: appearance — theme preference persisted in localStorage. */}
      <section
        className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
        aria-labelledby="appearance-heading"
        data-testid="appearance-section"
      >
        <h2 id="appearance-heading" className="font-mono text-base text-[var(--color-ink)]">
          Appearance
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          The theme applies instantly, before the first paint, and persists on this device.
        </p>
        <div role="radiogroup" aria-label="Theme" className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {THEME_OPTIONS.map((option) => (
            <div
              key={option.value}
              onClick={() => setThemePreference(option.value)}
              className={`flex cursor-pointer flex-col gap-1 p-3 text-sm ${
                themePreference === option.value
                  ? 'border-2 border-[var(--color-ink)] bg-[var(--color-surface-hover)] text-[var(--color-ink)]'
                  : 'border border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]'
              }`}
            >
              {/* The label wraps only the title so the radio's accessible name
                  stays a clean "Dark" / "High contrast" for tests and screen readers. */}
              <input
                id={`theme-${option.value}`}
                type="radio"
                name="theme-preference"
                value={option.value}
                checked={themePreference === option.value}
                onChange={() => setThemePreference(option.value)}
                className="sr-only"
              />
              <label
                htmlFor={`theme-${option.value}`}
                className="flex min-h-[44px] w-fit cursor-pointer items-center gap-2 px-1 font-medium"
              >
                <span aria-hidden="true">{option.icon}</span>
                {option.label}
              </label>
              <span className="text-xs text-[var(--color-muted)]">{option.description}</span>
            </div>
          ))}
        </div>
      </section>

      <section
        className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
        aria-labelledby="connected-agents-heading"
        data-testid="connected-agents-section"
      >
        <h2 id="connected-agents-heading" className="font-mono text-base text-[var(--color-ink)]">
          Connected agents
        </h2>
        <p className="text-xs text-[var(--color-muted)]">
          Always-on daemons pinging Curio appear automatically here, in comment <code>@</code> autocomplete, and in Task Board assignees.
          If started without <code>--name</code>, a daemon uses its API token label as its <code>@handle</code>.
        </p>
        <ul className="mt-3 divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-sm">
          {connectedAgents.map((agent) => (
            <li key={agent.handle} className="flex flex-wrap items-center gap-2 p-3">
              <span className="font-mono font-medium text-[var(--color-ink)]">@{agent.handle}</span>
              <span
                className={`border px-1.5 py-0.5 font-mono text-[11px] uppercase tracking-wide ${
                  agent.online
                    ? 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                    : 'border-[var(--color-line)] text-[var(--color-muted)]'
                }`}
              >
                {agent.online ? 'online' : 'offline'}
              </span>
              <span className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-muted)]">
                {agent.runner}
              </span>
              {agent.catch_all ? (
                <span className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-muted)]">
                  catch-all
                </span>
              ) : null}
              {agent.description ? (
                <span className="text-xs text-[var(--color-muted)]">{agent.description}</span>
              ) : null}
              <span className="ml-auto font-mono text-xs text-[var(--color-muted)]">
                seen {new Date(agent.last_seen_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            </li>
          ))}
          {connectedAgents.length === 0 ? (
            <li className="p-3 text-xs text-[var(--color-muted)]">
              No always-on agents connected yet. Start one with <code>npx -y curio-mcp agent start</code>.
            </li>
          ) : null}
        </ul>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="tokens-heading">
        <h2 id="tokens-heading" className="font-mono text-base text-[var(--color-ink)]">
          API tokens
        </h2>
        <p className="text-xs text-[var(--color-muted)]">
          Agents authenticate with <code>Authorization: Bearer curio_…</code>. Scopes hide tools they cannot use.
        </p>
        <form className="mt-3 text-sm" onSubmit={(event) => void createToken(event)}>
          {/* The text fields share one grid row so their labels and inputs line up. The artifact-scope
              hint is a grid item of its own, in the row beneath that field, so it never makes its
              column taller and lifts that field above the others (stacked in a single column below md). */}
          <div className="grid grid-cols-1 items-end gap-x-2 gap-y-2 md:grid-cols-[auto_auto_minmax(16rem,1fr)] md:gap-y-1">
            <div>
              <label className="block font-medium" htmlFor="token-name">
                Label
              </label>
              <input
                id="token-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="claude-code laptop"
                className="mt-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-[var(--color-ink)]"
              />
            </div>
            <div>
              <label className="block font-medium" htmlFor="token-expiry">
                Expires (optional)
              </label>
              <input
                id="token-expiry"
                type="date"
                value={expiresAt}
                onChange={(event) => setExpiresAt(event.target.value)}
                className="mt-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-[var(--color-ink)]"
              />
            </div>
            <div>
              <label className="block font-medium" htmlFor="token-artifact-scope">
                Only these artifacts (optional)
              </label>
              <input
                id="token-artifact-scope"
                value={artifactScopeText}
                onChange={(event) => setArtifactScopeText(event.target.value)}
                placeholder="quiet-harbor-4f2a, https://…/a/other-slug"
                aria-describedby="token-artifact-scope-help"
                className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-[var(--color-ink)]"
              />
            </div>
            <p id="token-artifact-scope-help" className="text-xs text-[var(--color-muted)] md:col-start-3">
              Slugs, <code>curio://</code> URIs, or artifact URLs, separated by commas. Leave empty for all artifacts you can access.
            </p>
          </div>
          {/* Scopes and the submit button wrap together below the fields. */}
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <fieldset className="flex flex-wrap gap-2">
              <legend className="block font-medium">Scopes</legend>
              {ALL_SCOPES.map((scope) => (
                <label key={scope} className="flex items-center gap-1 border border-[var(--color-line)] px-2 py-1 text-[var(--color-ink)]">
                  <input
                    type="checkbox"
                    checked={scopes.includes(scope)}
                    onChange={(event) =>
                      setScopes(event.target.checked ? [...scopes, scope] : scopes.filter((item) => item !== scope))
                    }
                  />
                  <code className="text-xs">{scope}</code>
                </label>
              ))}
            </fieldset>
            <button type="submit" className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]">
              Create token
            </button>
          </div>
        </form>

        {newToken ? (
          <div className="mt-3 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm" role="alert">
            <p className="font-medium">Copy this token now — it is shown once.</p>
            <code className="mt-1 block break-all bg-[var(--color-surface)] px-2 py-1 font-mono text-xs text-[var(--color-ink)]">{newToken}</code>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span aria-live="polite">
                <button
                  type="button"
                  data-testid="copy-new-token"
                  onClick={() => void copyToClipboard(newToken).then((ok) => setCopiedToken(ok))}
                  className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
                >
                  {copiedToken ? 'Copied' : 'Copy'}
                </button>
              </span>
              <button type="button" className="border border-[var(--color-warning)] px-2 py-1 text-xs" onClick={() => setNewToken(null)}>
                I saved it
              </button>
            </div>
          </div>
        ) : null}

        {activeTokens.length > 1 ? (
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 text-xs">
            {confirmRevokeAll ? (
              <div
                className="flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-1.5"
                data-testid="revoke-all-tokens-confirm"
              >
                <span className="font-medium text-[var(--color-danger)]">
                  Revoke all {activeTokens.length} active tokens?
                </span>
                <button
                  type="button"
                  disabled={revokingAll}
                  onClick={() => void revokeAllActiveTokens()}
                  data-testid="revoke-all-tokens-confirm-btn"
                  className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-2.5 py-1 font-medium text-[var(--color-danger-ink)] disabled:opacity-60"
                >
                  {revokingAll ? 'Revoking…' : 'Confirm revoke all'}
                </button>
                <button
                  type="button"
                  disabled={revokingAll}
                  onClick={() => setConfirmRevokeAll(false)}
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 py-1 text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmRevokeAll(true)}
                data-testid="revoke-all-tokens-trigger"
                className="border border-[var(--color-danger)] px-3 py-1 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]"
              >
                Revoke all
              </button>
            )}
          </div>
        ) : null}

        <ul className="mt-4 divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-sm" data-testid="active-tokens-list">
          {activeTokens.map((token) => (
              <li key={token.id} className="flex flex-wrap items-center gap-2 p-3" data-testid="active-token-row">
                <span className="font-medium">{token.name}</span>
                <code className="text-xs text-[var(--color-muted)]">curio_{token.prefix}_…</code>
                <span className="text-xs">{token.scopes.join(', ')}</span>
                {token.artifact_scope ? (
                  <span
                    className="border border-[var(--color-line)] px-1.5 py-0.5 text-xs text-[var(--color-ink)]"
                    title={token.artifact_scope.join(', ')}
                    data-testid="token-artifact-scope"
                  >
                    {token.artifact_scope.length === 1
                      ? `only ${token.artifact_scope[0]}`
                      : `only ${token.artifact_scope.length} artifacts`}
                  </span>
                ) : null}
                <span className="text-xs text-[var(--color-muted)]">
                  {token.last_used_at ? `last used ${new Date(token.last_used_at).toLocaleString()}` : 'never used'}
                </span>
                <button type="button" onClick={() => setPendingRevokeToken(token)} className="ml-auto text-xs text-[var(--color-danger)] underline">
                  Revoke
                </button>
              </li>
            ))}
          {activeTokens.length === 0 ? (
            <li className="p-3 text-[var(--color-muted)]">No active API tokens.</li>
          ) : null}
        </ul>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="sessions-heading">
        <h2 id="sessions-heading" className="font-mono text-base text-[var(--color-ink)]">
          Active sessions
        </h2>
        <ul
          className="mt-3 divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-sm"
          aria-labelledby="sessions-heading"
          data-testid="active-sessions-list"
        >
          {activeSessions.map((session) => (
            <li key={session.id} className="flex flex-wrap items-center gap-2 p-3" data-testid="active-session-row">
              <span>{session.current ? 'This device' : (session.user_agent ?? 'Unknown device')}</span>
              <span
                className="border border-[var(--color-line)] px-1.5 py-0.5 text-xs text-[var(--color-muted)]"
                data-testid="session-auth-method"
              >
                {authMethodLabel(session.auth_method)}
              </span>
              <span className="text-xs text-[var(--color-muted)]">
                {new Date(session.last_seen_at).toLocaleString()} · {session.ip ?? 'no ip'}
              </span>
              <button type="button" onClick={() => setPendingRevokeSession(session)} className="ml-auto text-xs text-[var(--color-danger)] underline">
                Revoke
              </button>
            </li>
          ))}
          {activeSessions.length === 0 ? (
            <li className="p-3 text-[var(--color-muted)]" data-testid="active-sessions-empty">No active sessions.</li>
          ) : null}
        </ul>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="export-heading">
        <h2 id="export-heading" className="font-mono text-base text-[var(--color-ink)]">
          Export my library
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Builds a ZIP with fixed safe paths inside the no-network export worker. Every export is audited.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <label className="sr-only" htmlFor="bulk-export-scope">
            Export scope
          </label>
          <CurioSelect
            id="bulk-export-scope"
            aria-label="Export scope"
            value={bulkScope}
            onChange={(val) => setBulkScope(val as 'mine' | 'shared')}
            options={[
              { value: 'mine', label: 'Owned by me' },
              { value: 'shared', label: 'Shared with me' },
            ]}
            className="text-sm"
          />
          <button
            type="button"
            disabled={bulkState === 'running'}
            onClick={() => {
              void (async () => {
                setBulkState('running');
                setError(null);
                try {
                  const { blob, filename } = await api.exportBulk(bulkScope);
                  const url = URL.createObjectURL(blob);
                  const anchor = document.createElement('a');
                  anchor.href = url;
                  anchor.download = filename;
                  anchor.rel = 'noopener';
                  document.body.appendChild(anchor);
                  anchor.click();
                  anchor.remove();
                  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
                  setNotice(`Exported ${filename}.`);
                } catch (err) {
                  setError(err instanceof ApiError ? err.message : 'Bulk export failed.');
                } finally {
                  setBulkState('idle');
                }
              })();
            }}
            className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
            data-testid="bulk-export"
          >
            {bulkState === 'running' ? 'Exporting…' : 'Download ZIP'}
          </button>
        </div>
      </section>

      <section
        className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
        aria-labelledby="approvals-heading"
      >
        <h2 id="approvals-heading" className="font-mono text-base text-[var(--color-ink)]">
          Capability approvals
        </h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Artifacts you allowed to use browser storage or <code>ai.complete</code>. Approvals are per artifact and
          version and bound to this browser.
        </p>
        {approvals.length === 0 ? (
          <p className="mt-3 text-sm text-[var(--color-muted)]" data-testid="approvals-empty">
            No saved approvals.
          </p>
        ) : (
          <ul
            className="mt-3 divide-y divide-[var(--color-line)] border border-[var(--color-line)]"
            data-testid="approval-list"
          >
            {approvals.map((entry) => (
              <li
                key={`${entry.capability}-${entry.slug}-${entry.version}`}
                className="flex items-center gap-2 p-3 text-sm"
                data-testid="approval-row"
                data-capability={entry.capability}
              >
                <a className="min-w-0 flex-1 truncate underline" href={`/a/${entry.slug}/v/${entry.version}`}>
                  {entry.slug}
                </a>
                <span className="border border-[var(--color-line)] px-2 py-0.5 text-xs">v{entry.version}</span>
                <span
                  className={`px-2 py-0.5 text-xs ${
                    entry.capability === 'ai.complete'
                      ? 'border border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                      : 'border border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                  }`}
                  data-testid="approval-capability"
                >
                  {entry.capability}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (entry.capability === 'ai.complete') revokeAiConsent(entry.slug, entry.version);
                    else revokeStorageConsent(entry.slug, entry.version);
                    loadApprovals();
                    setNotice(`Revoked ${entry.capability} approval for ${entry.slug} v${entry.version}.`);
                  }}
                  className="text-xs text-[var(--color-danger)] underline"
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5"
        aria-labelledby="notifications-heading"
      >
        <h2 id="notifications-heading" className="font-mono text-base text-[var(--color-ink)]">
          Notifications
        </h2>
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={commentNotifications}
            disabled={preferenceState === 'saving'}
            onChange={(event) => void toggleCommentNotifications(event.target.checked)}
            data-testid="comment-notifications-toggle"
            className="mt-0.5"
          />
          <span>
            Email me about new comments on artifacts I own or have commented on.
            <span className="block text-xs text-[var(--color-muted)]">
              Off by default. Notifications name the artifact and the commenter only — never the comment text.
            </span>
          </span>
        </label>
      </section>

      <section className="border border-[var(--color-line)] bg-[var(--color-surface)] p-5" aria-labelledby="aliases-heading">
        <h2 id="aliases-heading" className="font-mono text-base text-[var(--color-ink)]">
          Email aliases
        </h2>
        <p className="text-xs text-[var(--color-muted)]">
          Primary: <strong>{primary}</strong>. Grants sent to a verified alias reach this account.
        </p>
        <form className="mt-3 flex flex-wrap items-end gap-2 text-sm" onSubmit={(event) => void addAlias(event)}>
          <div>
            <label className="block font-medium" htmlFor="alias-email">
              Add alias
            </label>
            <input
              id="alias-email"
              type="email"
              value={aliasEmail}
              onChange={(event) => setAliasEmail(event.target.value)}
              className="mt-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-[var(--color-ink)]"
              placeholder="also-me@example.com"
            />
          </div>
          <button type="submit" className="border border-[var(--color-line)] px-3 py-1.5">
            Send verification
          </button>
        </form>
        <ul className="mt-3 space-y-2 text-sm">
          {aliases.map((alias) => (
            <li key={alias.email} className="flex items-center gap-2">
              <code className="text-xs">{alias.email}</code>
              <span className="text-xs text-[var(--color-muted)]">verified {new Date(alias.verified_at).toLocaleDateString()}</span>
              <button
                type="button"
                className="ml-auto text-xs text-[var(--color-danger)] underline"
                onClick={() => {
                  setError(null);
                  void api
                    .removeAlias(alias.email)
                    .then(refresh)
                    .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not remove the alias.'));
                }}
              >
                Remove
              </button>
            </li>
          ))}
          {aliases.length === 0 ? <li className="text-[var(--color-muted)]">No aliases.</li> : null}
        </ul>
      </section>

      <Dialog.Root
        open={pendingRevokeToken !== null}
        onOpenChange={(next) => {
          if (!next && !revokingItem) setPendingRevokeToken(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            data-testid="revoke-token-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Revoke API token
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
              Revoke{' '}
              <span className="font-medium text-[var(--color-ink)]">
                {pendingRevokeToken?.name}{' '}
                <code className="font-mono text-xs text-[var(--color-ink-soft)]">curio_{pendingRevokeToken?.prefix}_…</code>
              </span>
              ? Any agent using this token will immediately lose access. This cannot be undone.
            </Dialog.Description>
            <div className="mt-5 flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={revokingItem}
                  data-testid="revoke-token-cancel"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={revokingItem}
                onClick={() => void confirmRevokeToken()}
                data-testid="revoke-token-confirm"
                className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {revokingItem ? 'Revoking…' : 'Revoke token'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={pendingRevokeSession !== null}
        onOpenChange={(next) => {
          if (!next && !revokingItem) setPendingRevokeSession(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            data-testid="revoke-session-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Revoke session
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
              Revoke the session for{' '}
              <span className="font-medium text-[var(--color-ink)]">
                {pendingRevokeSession?.current
                  ? 'This device'
                  : (pendingRevokeSession?.user_agent ?? 'Unknown device')}
              </span>
              ?{' '}
              {pendingRevokeSession?.current ? (
                <strong className="font-medium text-[var(--color-danger)]">
                  This is your current session — revoking it signs this browser out immediately.
                </strong>
              ) : (
                'That device will need to sign in again to access Curio.'
              )}
            </Dialog.Description>
            <div className="mt-5 flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={revokingItem}
                  data-testid="revoke-session-cancel"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={revokingItem}
                onClick={() => void confirmRevokeSession()}
                data-testid="revoke-session-confirm"
                className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {revokingItem ? 'Revoking…' : 'Revoke session'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
