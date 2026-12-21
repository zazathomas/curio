import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { Search, X } from 'lucide-react';
import { api, ApiError, type ConnectedAgentView, type MeResponse, type SessionSummary, type TokenSummary } from '../lib/api';
import { MAX_ARTIFACT_SCOPE, parseArtifactScopeInput } from '../lib/artifactScope';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect } from '../components/CurioSelect';
import { SectionJumpNav, useWorkspaceName } from '../components/SectionJumpNav';
import { useAnnounce } from '../components/LiveAnnouncer';
import { useToast } from '../components/ToastProvider';
import { isPlausibleEmail } from '../components/UserEmailPicker';
import { listAiConsents, listStorageConsents, revokeAiConsent, revokeStorageConsent } from '../lib/bridge';
import { copyToClipboard } from '../lib/handoff';
import { useTheme, type ThemePreference } from '../lib/theme';
import { useDialogFocusRestore } from '../lib/workspaceFocus';
import './console.css';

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
  'curio:inspect',
  'admin',
];

/** Section ids double as the jump-nav targets and URL anchors (`/settings#tokens-section`). */
const SECTION_IDS = {
  appearance: 'appearance-section',
  agents: 'agents-section',
  tokens: 'tokens-section',
  sessions: 'sessions-section',
  export: 'export-section',
  approvals: 'approvals-section',
  notifications: 'notifications-section',
  aliases: 'aliases-section',
} as const;

/** Each list request is tracked on its own, so one failure never hides the other sections. */
type RequestKey = 'agents' | 'aliases' | 'preferences' | 'sessions' | 'tokens';
const REQUEST_KEYS: readonly RequestKey[] = ['agents', 'aliases', 'preferences', 'sessions', 'tokens'];

interface RequestState {
  loading: boolean;
  /** The server's own message (`ApiError.message`) or a fallback naming the failed request. */
  error: string | null;
}

const IDLE_REQUEST: RequestState = { loading: false, error: null };
const IDLE_REQUESTS: Record<RequestKey, RequestState> = {
  agents: IDLE_REQUEST,
  aliases: IDLE_REQUEST,
  preferences: IDLE_REQUEST,
  sessions: IDLE_REQUEST,
  tokens: IDLE_REQUEST,
};

/** Sections of the page, named in the page-level banner after a failed first load. */
const REQUEST_LABELS: Record<RequestKey, string> = {
  agents: 'Connected agents',
  aliases: 'Email aliases',
  preferences: 'Notification preferences',
  sessions: 'Active sessions',
  tokens: 'API tokens',
};

/** Sections that own an inline notice next to their controls. */
type FeedbackKey = 'agents' | 'aliases' | 'approvals' | 'export' | 'notifications' | 'sessions' | 'tokens';
type FeedbackTone = 'success' | 'info' | 'danger';

interface Feedback {
  tone: FeedbackTone;
  message: string;
}

const FEEDBACK_STYLES: Record<FeedbackTone, string> = {
  success: 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]',
  info: 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]',
  danger: 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]',
};

const INPUT_CLASS = 'console-input';
/** The invalid state is a modifier, so the danger border never races a utility class. */
const INVALID_INPUT_CLASS = 'console-input is-invalid';
const FIELD_ERROR_CLASS = 'console-error';
/**
 * Shared button primitives. The token utilities are the Refined primary/danger pairs the
 * design guard in `test/opencode-design.test.ts` asserts; `.btn` supplies the shape.
 */
const PRIMARY_BUTTON_CLASS =
  'btn btn-primary border border-[var(--color-primary)] bg-[var(--color-primary)] font-medium text-[var(--color-on-primary)] disabled:opacity-60';
const NEUTRAL_BUTTON_CLASS =
  'btn btn-soft border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] disabled:opacity-60';
const DANGER_BUTTON_CLASS = 'btn btn-danger btn-sm font-medium disabled:opacity-60';

/** The server's message when it sent one (`ApiError.message`); otherwise a fallback naming the action. */
function describeError(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.message ? err.message : fallback;
}

/** Mirrors the server's `MAX_BULK_ARTIFACTS` (apps/server/src/services/export.ts) for the limit copy on this page. */
const BULK_EXPORT_MAX_ARTIFACTS = 200;
const BYTES_PER_MIB = 1024 * 1024;

function formatBytes(bytes: number): string {
  return bytes < BYTES_PER_MIB ? `${bytes} bytes` : `${Math.round((bytes / BYTES_PER_MIB) * 10) / 10} MiB`;
}

/**
 * Copy for a bulk export the server refused as too large (`413 payload_too_large`). The server
 * names the configured limit and the observed size; this turns them into a sentence with the
 * way forward, and never repeats anything from the artifacts themselves.
 */
function describeBulkExportLimit(err: ApiError): string {
  const { limit, observed } = err.payload;
  if (typeof limit === 'number' && typeof observed === 'number') {
    if (limit === BULK_EXPORT_MAX_ARTIFACTS) {
      return `This scope holds ${observed} artifacts you can download, and one export can contain at most ${limit}. Remove artifacts you no longer need from this scope, then try again.`;
    }
    return `The export would be ${formatBytes(observed)}, exceeding the ${formatBytes(limit)} limit for one export. Remove your largest artifacts from this scope, then try again.`;
  }
  return `${err.message} Remove artifacts you no longer need from this scope, then try again.`;
}

/** Exactly the scopes an always-on daemon needs; "Prepare agent token" pre-selects them. */
const AGENT_TOKEN_SCOPES: readonly string[] = ['curio:read', 'curio:write', 'curio:comment'];
/** Suggested API token label for a daemon; a label the viewer already typed is kept. */
const AGENT_TOKEN_LABEL = 'agent-daemon';

/**
 * Ready-to-copy setup commands for an always-on agent, each on one line: browser sign-in, then
 * registering and starting the daemon against this Curio installation.
 */
function agentConnectCommands(origin: string): string[] {
  return [
    `npx -y curio-mcp login --url ${origin}`,
    `npx -y curio-mcp agent init --url ${origin}`,
    'npx -y curio-mcp agent start',
  ];
}

/** Case-insensitive filter: every whitespace-separated term must match at least one field. */
function matchesFilter(fields: readonly (string | null | undefined)[], query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** A past expiry would mint a token that is already dead, so it is caught before the request. */
function expiryError(expiresAt: string): string | null {
  if (!expiresAt) return null;
  const endOfDay = new Date(`${expiresAt}T23:59:59`);
  return Number.isNaN(endOfDay.getTime()) || endOfDay.getTime() <= Date.now()
    ? 'Pick a date in the future, or leave this empty for a token that never expires.'
    : null;
}

// AUTH-3: label the sign-in path so a user can spot a session that did not come through SSO.
function authMethodLabel(method: SessionSummary['auth_method']): string {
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
}

function sessionLabel(session: SessionSummary): string {
  return session.current ? 'This device' : (session.user_agent ?? 'Unknown device');
}

/** Shared console card: structured header bar, muted description and a hairline anchor target. */
function SettingsSection({
  id,
  headingId,
  anchorOffset,
  testId,
  title,
  description,
  children,
}: {
  id: string;
  headingId: string;
  /** Height of the sticky chrome above the page, so native anchor scrolls land below it. */
  anchorOffset: number;
  testId?: string;
  title: string;
  /** One line of context under the heading, like a library card's lead copy. */
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      data-testid={testId}
      className="console-card curio-card border border-[var(--color-line)] bg-[var(--color-surface)]"
      aria-labelledby={headingId}
      style={anchorOffset > 0 ? { scrollMarginTop: anchorOffset } : undefined}
    >
      <div className="console-card-head">
        <div className="console-card-heading">
          <h2 id={headingId} tabIndex={-1} className="console-card-title">
            {title}
          </h2>
          {description ? <p className="console-card-desc">{description}</p> : null}
        </div>
      </div>
      <div className="console-card-body">{children}</div>
    </section>
  );
}

/**
 * Inline notice inside a section. Failures are alerts; outcomes are polite live text. The page's
 * toasts already announce the same message, so success text here stays out of the alert channel.
 */
function SectionFeedback({ feedback, testId }: { feedback: Feedback; testId: string }) {
  return (
    <p
      role={feedback.tone === 'danger' ? 'alert' : undefined}
      aria-live={feedback.tone === 'danger' ? undefined : 'polite'}
      className={`console-feedback mt-3 border px-3 py-2 text-sm ${FEEDBACK_STYLES[feedback.tone]}`}
      data-testid={testId}
    >
      {feedback.message}
    </p>
  );
}

/** Retryable failure for a list request; never a silent empty list. */
function LoadError({ message, retrying, onRetry, testId }: { message: string; retrying: boolean; onRetry: () => void; testId: string }) {
  return (
    <div
      role="alert"
      className="console-feedback mt-3 flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
      data-testid={testId}
    >
      <span className="min-w-0 flex-1">{message}</span>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="btn btn-soft border border-[var(--color-danger)] text-[var(--color-danger)]"
      >
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}

/** Placeholder rows while a list is on its first load, so no empty state flashes first. */
function ListSkeleton({ label }: { label: string }) {
  return (
    <li aria-busy="true">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true" className="space-y-2">
        <div className="skeleton h-4 w-2/5 max-w-xs" />
        <div className="skeleton h-3 w-3/5 max-w-sm" />
      </div>
    </li>
  );
}

/** Live, unrevoked tokens whose optional expiry has not passed. */
export function filterActiveTokens(tokens: readonly TokenSummary[] | null, now: number): TokenSummary[] {
  return (tokens ?? []).filter(
    (token) => !token.revoked_at && !(token.expires_at && token.expires_at <= now),
  );
}

/**
 * Live sessions only (WEB-6): the server already filters, this guards stale responses. Local and
 * plugin auth have no session row, so the server synthesizes `current-local` with
 * `expires_at === now`; honouring `active` keeps the current browser listed instead of hiding it
 * behind an expiry comparison that loses to clock skew by a few milliseconds.
 */
export function filterActiveSessions(sessions: readonly SessionSummary[] | null, now: number): SessionSummary[] {
  return (sessions ?? []).filter(
    (session) => !session.revoked_at && (session.active || session.expires_at > now),
  );
}

/** Live search input for a list, with a match count and a one-tap reset. */
function ListFilter({
  id,
  label,
  placeholder,
  value,
  onChange,
  total,
  shown,
  noun,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  /** Number of items before filtering. */
  total: number;
  /** Number of items that match the current query. */
  shown: number;
  /** Singular noun for the items; the plural adds an "s". Also names the in-input clear button. */
  noun: string;
}) {
  const filtered = value.trim().length > 0;
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="relative min-w-0 flex-1 basis-56">
        <label className="sr-only" htmlFor={id}>
          {label}
        </label>
        <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-muted)]" aria-hidden="true" />
        <input
          id={id}
          type="text"
          inputMode="search"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className={`${INPUT_CLASS} has-icon${filtered ? ' has-clear' : ''}`}
        />
        {filtered ? (
          <button
            type="button"
            aria-label={`Clear the ${noun} filter`}
            onClick={() => onChange('')}
            className="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-[var(--radius-control)] text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <p className="text-xs text-[var(--color-muted)]" aria-live="polite" data-testid={`${id}-count`}>
        {filtered
          ? `${shown} of ${total} ${noun}${total === 1 ? '' : 's'} match`
          : `${total} ${noun}${total === 1 ? '' : 's'}`}
      </p>
    </div>
  );
}

/** Row shown when a filter excludes every item: names the query and offers a one-click reset. */
function NoMatchRow({ query, noun, onClear }: { query: string; noun: string; onClear: () => void }) {
  return (
    <li className="console-empty">
      No {noun}s match <q className="break-all font-mono text-[var(--color-ink)]">{query.trim()}</q>.
      <button
        type="button"
        onClick={onClear}
        className="btn btn-ghost ml-2"
      >
        Clear filter
      </button>
    </li>
  );
}

/** Settings (WEB-6): API tokens, sessions, verified email aliases. */
export function SettingsPage({ me }: SettingsPageProps) {
  /* UI-UX U6: appearance preference (persisted via useTheme → localStorage). */
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const toast = useToast();
  const announce = useAnnounce();
  // List data stays `null` until its first successful load, which keeps the loading and error
  // states distinct from a genuinely empty list.
  const [tokens, setTokens] = useState<TokenSummary[] | null>(null);
  const [connectedAgents, setConnectedAgents] = useState<ConnectedAgentView[] | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [aliases, setAliases] = useState<{ email: string; verified_at: number }[] | null>(null);
  const [primary, setPrimary] = useState<string | null>(null);
  const [requests, setRequests] = useState<Record<RequestKey, RequestState>>(IDLE_REQUESTS);
  // Per-section monotonic sequence numbers: newer requests supersede older responses.
  const requestSeqRef = useRef<Record<RequestKey, number>>({
    agents: 0,
    aliases: 0,
    preferences: 0,
    sessions: 0,
    tokens: 0,
  });
  // Blob URLs are revoked after the click has had time to start the download; cleaned on unmount.
  const exportTimersRef = useRef(new Map<number, string>());
  // The page-level banner reports only a failed first load; later failures stay inside their section.
  const [firstLoadFailed, setFirstLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['curio:read', 'curio:write', 'curio:export']);
  const [expiresAt, setExpiresAt] = useState('');
  // AI-3: optional artifact-scoped sub-token; slugs, curio:// URIs, or artifact URLs.
  const [artifactScopeText, setArtifactScopeText] = useState('');
  const [tokenErrors, setTokenErrors] = useState<{ name: string | null; expiry: string | null; scope: string | null }>({
    name: null,
    expiry: null,
    scope: null,
  });
  const [creatingToken, setCreatingToken] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [tokenQuery, setTokenQuery] = useState('');
  const [sessionQuery, setSessionQuery] = useState('');
  const [aliasEmail, setAliasEmail] = useState('');
  const [aliasEmailError, setAliasEmailError] = useState<string | null>(null);
  const [addingAlias, setAddingAlias] = useState(false);
  const [removingAlias, setRemovingAlias] = useState<string | null>(null);
  // The handle whose removal is in flight; the other rows' Remove buttons wait for it to settle.
  const [removingAgent, setRemovingAgent] = useState<string | null>(null);
  // `null` until the viewer folds or unfolds the setup panel: before that it follows the list,
  // opening on its own only once the list has loaded and is empty.
  const [connectPanelOverride, setConnectPanelOverride] = useState<boolean | null>(null);
  const [copiedCommand, setCopiedCommand] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<Partial<Record<FeedbackKey, Feedback | null>>>({});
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
  // A successful revoke detaches the row that opened the dialog, so focus returns to the section.
  const revokeTokenFocus = useDialogFocusRestore('#tokens-heading');
  const revokeSessionFocus = useDialogFocusRestore('#sessions-heading');
  const [revokingItem, setRevokingItem] = useState(false);
  // A failed revoke is reported inside the open dialog, next to the control that caused it.
  const [revokeError, setRevokeError] = useState<string | null>(null);

  /** Show a message inside one section, so failures and outcomes stay next to their controls. */
  const notifySection = (key: FeedbackKey, tone: FeedbackTone, message: string): void => {
    setFeedback((current) => ({ ...current, [key]: { tone, message } }));
  };

  /** Drop a section's notice; a new attempt starts from a clean slate instead of stacking stale text. */
  const clearSectionFeedback = (key: FeedbackKey): void => {
    setFeedback((current) => (current[key] ? { ...current, [key]: null } : current));
  };

  /**
   * Run one list request under its own key. A failure records its message and resolves `false`
   * instead of rejecting, so the requests sharing a `Promise.all` still land their data. A 401 is
   * left alone: the shell notices the ended session and swaps in the signed-out page.
   */
  const trackRequest = async <T,>(
    key: RequestKey,
    request: Promise<T>,
    fallback: string,
  ): Promise<{ ok: true; value: T } | { ok: false; stale?: boolean }> => {
    const seq = (requestSeqRef.current[key] ?? 0) + 1;
    requestSeqRef.current[key] = seq;
    setRequests((current) => ({ ...current, [key]: { loading: true, error: current[key].error } }));
    try {
      const value = await request;
      if (requestSeqRef.current[key] !== seq) return { ok: false, stale: true };
      setRequests((current) => ({ ...current, [key]: { loading: false, error: null } }));
      return { ok: true, value };
    } catch (err) {
      if (requestSeqRef.current[key] !== seq) return { ok: false, stale: true };
      const signedOut = err instanceof ApiError && err.status === 401;
      setRequests((current) => ({
        ...current,
        [key]: { loading: false, error: signedOut ? null : describeError(err, fallback) },
      }));
      return { ok: false };
    }
  };

  const loadTokens = async (): Promise<boolean> => {
    const outcome = await trackRequest('tokens', api.tokens(), 'Could not load API tokens.');
    if (outcome.ok) setTokens(outcome.value.tokens);
    return outcome.ok || outcome.stale === true;
  };

  const loadSessions = async (): Promise<boolean> => {
    const outcome = await trackRequest('sessions', api.sessions(), 'Could not load active sessions.');
    if (outcome.ok) setSessions(outcome.value.sessions);
    return outcome.ok || outcome.stale === true;
  };

  const loadAliases = async (): Promise<boolean> => {
    const outcome = await trackRequest('aliases', api.aliases(), 'Could not load email aliases.');
    if (outcome.ok) {
      setAliases(outcome.value.aliases);
      setPrimary(outcome.value.primary);
    }
    return outcome.ok || outcome.stale === true;
  };

  const loadAgents = async (): Promise<boolean> => {
    const outcome = await trackRequest('agents', api.agents(), 'Could not load connected agents.');
    if (outcome.ok) setConnectedAgents(outcome.value.agents);
    return outcome.ok || outcome.stale === true;
  };

  const loadPreferences = async (): Promise<boolean> => {
    const outcome = await trackRequest('preferences', api.preferences(), 'Could not load your notification preference.');
    if (outcome.ok) setCommentNotifications(outcome.value.comment_notifications);
    return outcome.ok || outcome.stale === true;
  };

  /** Reload every list; resolves to the requests that failed this time. */
  const refresh = async (): Promise<RequestKey[]> => {
    const outcomes = await Promise.all([loadTokens(), loadSessions(), loadAliases(), loadAgents(), loadPreferences()]);
    return REQUEST_KEYS.filter((_, index) => outcomes[index] === false);
  };

  useEffect(() => {
    if (!me?.authenticated) return;
    void refresh().then((failed) => {
      if (failed.length > 0) setFirstLoadFailed(true);
    });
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

  // The "Copied" label on a setup command fades back to "Copy" shortly after the click.
  useEffect(() => {
    if (copiedCommand === null) return;
    const timer = window.setTimeout(() => setCopiedCommand(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedCommand]);

  /*
   * The sticky chrome (app header + jump nav) covers the top of the viewport. Native anchor scrolls
   * — a cold deep link such as `/settings#tokens-section`, or the browser re-anchoring to the fragment
   * while the lists load — must land each section below it, so every section carries the measured
   * height as `scroll-margin-top`. Clicks on the jump nav scroll through its own handler.
   */
  const [anchorOffset, setAnchorOffset] = useState(0);
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('[data-app-header]');
    const nav = document.querySelector<HTMLElement>('[data-testid="section-jump-nav"]');
    if (!header || !nav) return;
    const measure = (): void => {
      const next = Math.ceil(header.getBoundingClientRect().height + nav.getBoundingClientRect().height);
      setAnchorOffset((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const timers = exportTimersRef.current;
    return () => {
      for (const [timer, url] of timers) {
        window.clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      timers.clear();
    };
  }, []);

  /** Report a failed mutation the same way everywhere: toast, screen-reader announcement, inline alert. */
  const reportFailure = (key: FeedbackKey, title: string, message: string): void => {
    toast({ title, description: message, tone: 'danger' });
    announce(`${title} ${message}`);
    notifySection(key, 'danger', message);
  };

  /** Report a completed mutation: toast, screen-reader announcement, and an inline outcome notice. */
  const reportOutcome = (key: FeedbackKey, title: string, message: string): void => {
    toast({ title, description: message, tone: 'info' });
    announce(message);
    notifySection(key, 'info', message);
  };

  // Hooks stay above the auth guard so the hook order is identical while signed in or out.
  const activeTokens = useMemo(() => filterActiveTokens(tokens, Date.now()), [tokens]);
  const activeSessions = useMemo(() => filterActiveSessions(sessions, Date.now()), [sessions]);
  // Live filters narrow the lists by name, prefix, scope, device, sign-in method, or IP.
  const visibleTokens = useMemo(
    () =>
      activeTokens.filter((token) =>
        matchesFilter(
          [token.name, token.prefix, `curio_${token.prefix}_…`, ...token.scopes, ...(token.artifact_scope ?? [])],
          tokenQuery,
        ),
      ),
    [activeTokens, tokenQuery],
  );
  const visibleSessions = useMemo(
    () =>
      activeSessions.filter((session) =>
        matchesFilter(
          [sessionLabel(session), session.user_agent, session.auth_method, authMethodLabel(session.auth_method), session.ip],
          sessionQuery,
        ),
      ),
    [activeSessions, sessionQuery],
  );

  if (!me?.authenticated) {
    return <ErrorPage status={401} authenticated={false} />;
  }

  /** A list that has never loaded and is in error has nothing to show, so its frame is not drawn. */
  const tokensListMissing = tokens === null && requests.tokens.error !== null;
  const sessionsListMissing = sessions === null && requests.sessions.error !== null;
  const aliasesListMissing = aliases === null && requests.aliases.error !== null;
  const agentsListMissing = connectedAgents === null && requests.agents.error !== null;
  // The setup panel follows the agent list until the viewer toggles it: closed while loading, open
  // on its own once an empty list has loaded.
  const connectPanelOpen = connectPanelOverride ?? (connectedAgents !== null && connectedAgents.length === 0);
  const agentOrigin = window.location.origin;
  const agentCommands = agentConnectCommands(agentOrigin);
  /** The banner names only the sections still in error, so it clears once their retries succeed. */
  const failedRequests = REQUEST_KEYS.filter((key) => requests[key].error !== null);
  const retrying = failedRequests.some((key) => requests[key].loading);

  const createToken = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (creatingToken) return;
    clearSectionFeedback('tokens');
    // Field errors are reported on their own controls (aria-invalid / aria-describedby) and focus
    // moves to the first one, so nothing is sent until the form is valid.
    const artifactScope = parseArtifactScopeInput(artifactScopeText);
    const nextErrors = {
      name: name.trim() ? null : 'Give the token a label.',
      expiry: expiryError(expiresAt),
      scope:
        artifactScope.invalid.length > 0
          ? `Artifact references must be slugs like "quiet-harbor-4f2a", curio:// URIs, or artifact URLs. Not recognised: ${artifactScope.invalid
              .slice(0, 3)
              .join(', ')}${artifactScope.invalid.length > 3 ? ', …' : ''}.`
          : artifactScope.slugs.length > MAX_ARTIFACT_SCOPE
            ? `A token can be limited to at most ${MAX_ARTIFACT_SCOPE} artifacts (you listed ${artifactScope.slugs.length}).`
            : null,
    };
    setTokenErrors(nextErrors);
    if (nextErrors.name || nextErrors.expiry || nextErrors.scope) {
      const firstInvalid = nextErrors.name ? 'token-name' : nextErrors.expiry ? 'token-expiry' : 'token-artifact-scope';
      document.getElementById(firstInvalid)?.focus();
      return;
    }
    setCreatingToken(true);
    try {
      const result = await api.createToken({
        name: name.trim(),
        scopes,
        ...(expiresAt ? { expires_at: new Date(`${expiresAt}T23:59:59`).toISOString() } : {}),
        ...(artifactScope.slugs.length > 0 ? { artifact_scope: artifactScope.slugs } : {}),
      });
      const summary = `Created API token "${result.token_record.name}". Copy it now — it is shown once.`;
      setNewToken(result.token);
      setName('');
      setArtifactScopeText('');
      toast({ title: 'API token created', description: summary, tone: 'success' });
      announce(summary);
      await loadTokens();
    } catch (err) {
      reportFailure('tokens', 'Token not created.', describeError(err, 'Could not create the token.'));
    } finally {
      setCreatingToken(false);
    }
  };

  const confirmRevokeToken = async (): Promise<void> => {
    if (!pendingRevokeToken) return;
    setRevokingItem(true);
    setRevokeError(null);
    setConfirmRevokeAll(false);
    clearSectionFeedback('tokens');
    try {
      await api.revokeToken(pendingRevokeToken.id);
      const summary = `Revoked API token "${pendingRevokeToken.name}".`;
      setPendingRevokeToken(null);
      reportOutcome('tokens', 'API token revoked.', summary);
      await loadTokens();
    } catch (err) {
      const message = describeError(err, 'Could not revoke the token.');
      setRevokeError(message);
      toast({ title: 'Token not revoked.', description: message, tone: 'danger' });
    } finally {
      setRevokingItem(false);
    }
  };

  const revokeAllActiveTokens = async (): Promise<void> => {
    setRevokingAll(true);
    clearSectionFeedback('tokens');
    try {
      const result = await api.revokeAllTokens('active');
      setConfirmRevokeAll(false);
      reportOutcome('tokens', 'API tokens revoked.', `Revoked ${result.revoked} API token${result.revoked === 1 ? '' : 's'}.`);
    } catch (err) {
      reportFailure('tokens', 'Tokens not revoked.', describeError(err, 'Could not revoke all tokens.'));
    } finally {
      // A partial failure can leave some tokens revoked, so the list is reloaded either way.
      await loadTokens();
      setRevokingAll(false);
    }
  };

  const confirmRevokeSession = async (): Promise<void> => {
    if (!pendingRevokeSession) return;
    setRevokingItem(true);
    setRevokeError(null);
    clearSectionFeedback('sessions');
    const wasCurrent = pendingRevokeSession.current;
    try {
      await api.revokeSession(pendingRevokeSession.id);
      const summary = wasCurrent
        ? 'Your current session was revoked. This browser is signed out.'
        : `Revoked the session for ${sessionLabel(pendingRevokeSession)}. That device must sign in again.`;
      setPendingRevokeSession(null);
      reportOutcome('sessions', 'Session revoked.', summary);
      await loadSessions();
    } catch (err) {
      const message = describeError(err, 'Could not revoke the session.');
      setRevokeError(message);
      toast({ title: 'Session not revoked.', description: message, tone: 'danger' });
    } finally {
      setRevokingItem(false);
    }
  };

  const addAlias = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (addingAlias) return;
    clearSectionFeedback('aliases');
    const email = aliasEmail.trim().toLowerCase();
    let fieldError: string | null = null;
    if (!email) fieldError = 'Enter an email address.';
    else if (!isPlausibleEmail(email)) fieldError = 'Enter a valid email address, like also-me@example.com.';
    setAliasEmailError(fieldError);
    if (fieldError) {
      document.getElementById('alias-email')?.focus();
      return;
    }
    setAddingAlias(true);
    try {
      await api.addAlias(email);
      const summary = `Verification link sent to ${email}. Open it to attach the alias to your account.`;
      setAliasEmail('');
      toast({ title: 'Verification link sent.', description: summary, tone: 'success' });
      announce(summary);
      notifySection('aliases', 'success', summary);
    } catch (err) {
      // The server's refusals (already your primary email, already in use…) are about this address.
      const message = describeError(err, 'Could not add the alias.');
      setAliasEmailError(message);
      toast({ title: 'Alias not added.', description: message, tone: 'danger' });
      announce(`Alias not added. ${message}`);
    } finally {
      setAddingAlias(false);
    }
  };

  const removeAlias = async (email: string): Promise<void> => {
    if (removingAlias) return;
    setRemovingAlias(email);
    clearSectionFeedback('aliases');
    try {
      await api.removeAlias(email);
      reportOutcome('aliases', 'Alias removed.', `Removed alias ${email}.`);
      await loadAliases();
    } catch (err) {
      reportFailure('aliases', 'Alias not removed.', describeError(err, 'Could not remove the alias.'));
    } finally {
      setRemovingAlias(null);
    }
  };

  const removeAgent = async (handle: string): Promise<void> => {
    if (removingAgent !== null) return;
    setRemovingAgent(handle);
    clearSectionFeedback('agents');
    try {
      const result = await api.disconnectAgent(handle);
      reportOutcome(
        'agents',
        'Agent removed.',
        result.removed
          ? `Removed @${handle} from your connected agents. A daemon that is still running signs back in on its next heartbeat.`
          : `@${handle} was already removed.`,
      );
      await loadAgents();
    } catch (err) {
      reportFailure('agents', 'Agent not removed.', describeError(err, 'Could not remove the agent.'));
    } finally {
      setRemovingAgent(null);
    }
  };

  const copyAgentCommand = (index: number): void => {
    const command = agentConnectCommands(window.location.origin)[index];
    if (!command) return;
    void copyToClipboard(command).then((ok) => setCopiedCommand(ok ? index : null));
  };

  /** Jump to the API token form with a daemon's scopes pre-selected (and a label, if none was typed). */
  const prepareAgentToken = (): void => {
    setScopes([...AGENT_TOKEN_SCOPES]);
    setName((current) => (current.trim() ? current : AGENT_TOKEN_LABEL));
    clearSectionFeedback('tokens');
    // The section's `scroll-margin-top` keeps it below the sticky chrome; focus must not undo that.
    document.getElementById(SECTION_IDS.tokens)?.scrollIntoView({ block: 'start' });
    document.getElementById('token-name')?.focus({ preventScroll: true });
  };

  const exportLibrary = async (): Promise<void> => {
    if (bulkState === 'running') return;
    clearSectionFeedback('export');
    setBulkState('running');
    toast({ title: 'Building your library export…', tone: 'info' });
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
      const timer = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        exportTimersRef.current.delete(timer);
      }, 10_000);
      exportTimersRef.current.set(timer, url);
      const summary = `Exported ${filename}.`;
      toast({ title: 'Library exported.', description: summary, tone: 'success' });
      announce(summary);
      notifySection('export', 'success', summary);
    } catch (err) {
      if (err instanceof ApiError && err.status === 413 && err.code === 'payload_too_large') {
        reportFailure('export', 'Library export is too large.', describeBulkExportLimit(err));
      } else {
        reportFailure('export', 'Export failed.', describeError(err, 'Bulk export failed.'));
      }
    } finally {
      setBulkState('idle');
    }
  };

  const toggleCommentNotifications = async (enabled: boolean): Promise<void> => {
    clearSectionFeedback('notifications');
    const previous = commentNotifications;
    setCommentNotifications(enabled);
    setPreferenceState('saving');
    try {
      const prefs = await api.updatePreferences({ comment_notifications: enabled });
      setCommentNotifications(prefs.comment_notifications);
      const summary = prefs.comment_notifications ? 'Comment notification emails are on.' : 'Comment notification emails are off.';
      // The toast is the live status for this toggle; the checkbox itself shows the saved state.
      toast({ title: summary, tone: 'success' });
      announce(summary);
    } catch (err) {
      setCommentNotifications(previous);
      reportFailure('notifications', 'Preference not saved.', describeError(err, 'Could not save the notification preference.'));
    } finally {
      setPreferenceState('idle');
    }
  };

  const revokeApproval = (entry: { slug: string; version: number; capability: string }): void => {
    if (entry.capability === 'ai.complete') revokeAiConsent(entry.slug, entry.version);
    else revokeStorageConsent(entry.slug, entry.version);
    loadApprovals();
    reportOutcome('approvals', 'Approval revoked.', `Revoked ${entry.capability} approval for ${entry.slug} v${entry.version}.`);
  };

  const jumpItems = [
    { id: SECTION_IDS.appearance, label: 'Appearance' },
    { id: SECTION_IDS.agents, label: 'Agents', badge: connectedAgents?.length || undefined },
    { id: SECTION_IDS.tokens, label: 'Tokens', badge: activeTokens.length || undefined },
    { id: SECTION_IDS.sessions, label: 'Sessions', badge: activeSessions.length || undefined },
    { id: SECTION_IDS.export, label: 'Export' },
    { id: SECTION_IDS.approvals, label: 'Approvals', badge: approvals.length || undefined },
    { id: SECTION_IDS.notifications, label: 'Notifications' },
    { id: SECTION_IDS.aliases, label: 'Aliases', badge: aliases?.length || undefined },
  ];

  const workspaceName = useWorkspaceName();

  return (
    <div className="console-page">
      <header className="console-head">
        <div className="console-head-text">
          <nav aria-label="Breadcrumb" className="console-crumb" data-testid="settings-breadcrumb">
            <Link to="/">{workspaceName}</Link>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Settings</span>
          </nav>
          <h1 className="console-title">Settings</h1>
          <p className="console-lead">Your sign-in, connected agents, tokens, notification preferences, and saved approvals.</p>
        </div>
      </header>
      {me?.auth_source === 'plugin' ? (
        <p className="console-note" data-testid="identity-provider-badge">
          <span className="font-medium text-[var(--color-ink)]">External identity</span> — signed in via{' '}
          <code>{me.via === 'agent' ? 'gateway (MCP)' : 'gateway/plugin'}</code>. Curio keeps its own
          roles, grants, and audit trail; your provider owns the password.
        </p>
      ) : null}
      {/* Sticky jump navigation under the app header; every item is a real URL anchor. */}
      <SectionJumpNav items={jumpItems} ariaLabel="Settings sections" />

      {firstLoadFailed && failedRequests.length > 0 ? (
        <div
          role="alert"
          className="console-feedback flex flex-wrap items-center gap-3 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
          data-testid="settings-load-error"
        >
          <span className="min-w-0 flex-1">
            Could not load {failedRequests.map((key) => REQUEST_LABELS[key]).join(', ')}. Each section shows the reason
            next to its own Retry button.
          </span>
          <button
            type="button"
            disabled={retrying}
            onClick={() => void refresh()}
            className="btn btn-soft border border-[var(--color-danger)] text-[var(--color-danger)]"
          >
            {retrying ? 'Retrying…' : 'Retry everything'}
          </button>
        </div>
      ) : null}

      {/* UI-UX U6: appearance — theme preference persisted in localStorage. */}
      <SettingsSection
        id={SECTION_IDS.appearance}
        anchorOffset={anchorOffset}
        headingId="appearance-heading"
        testId="appearance-section"
        title="Appearance"
        description="The theme applies instantly, before the first paint, and persists on this device."
      >
        <div role="radiogroup" aria-label="Theme" className="console-option-grid">
          {THEME_OPTIONS.map((option) => (
            <div
              key={option.value}
              onClick={() => setThemePreference(option.value)}
              className={`console-option${themePreference === option.value ? ' is-selected' : ''}`}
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
              <label htmlFor={`theme-${option.value}`} className="console-option-label cursor-pointer">
                <span className="console-option-icon" aria-hidden="true">
                  {option.icon}
                </span>
                {option.label}
              </label>
              <span className="console-option-desc">{option.description}</span>
            </div>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.agents}
        anchorOffset={anchorOffset}
        headingId="connected-agents-heading"
        testId="connected-agents-section"
        title="Connected agents"
        description={
          <>
            Always-on daemons pinging Curio appear automatically here, in comment <code>@</code> autocomplete, and in Task Board assignees.
            If started without <code>--name</code>, a daemon uses its API token label as its <code>@handle</code>.
          </>
        }
      >
        {requests.agents.error ? (
          <LoadError
            message={`Connected agents did not load. ${requests.agents.error}`}
            retrying={requests.agents.loading}
            onRetry={() => void loadAgents()}
            testId="agents-load-error"
          />
        ) : null}
        {feedback.agents ? <SectionFeedback feedback={feedback.agents} testId="agents-feedback" /> : null}
        {/* Opens by itself once the list has loaded and is empty; the toggle keeps the viewer's choice. */}
        <div className="console-panel" data-testid="connect-agent-panel">
          <button
            type="button"
            aria-expanded={connectPanelOpen}
            aria-controls="connect-agent-steps"
            onClick={() => setConnectPanelOverride(!connectPanelOpen)}
            className="console-panel-toggle"
            data-testid="connect-agent-toggle"
          >
            <span>Connect an agent</span>
            <span className="font-mono text-xs text-[var(--color-muted)]" aria-hidden="true">
              {connectPanelOpen ? '−' : '+'}
            </span>
          </button>
          {connectPanelOpen ? (
            <div id="connect-agent-steps" className="console-panel-body">
              <p>
                Run these on the machine the daemon runs on. The first opens a sign-in page in your
                browser; the other two register the daemon with{' '}
                <code className="text-[var(--color-ink)]">{agentOrigin}</code> and start it.
              </p>
              <ol className="space-y-1.5">
                {agentCommands.map((command, index) => (
                  <li key={command} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-[var(--color-muted)]" aria-hidden="true">
                      {index + 1}.
                    </span>
                    <code className="console-command basis-64 break-all">{command}</code>
                    <span aria-live="polite">
                      <button
                        type="button"
                        onClick={() => copyAgentCommand(index)}
                        data-testid={`copy-agent-command-${index}`}
                        className={NEUTRAL_BUTTON_CLASS}
                      >
                        {copiedCommand === index ? 'Copied' : 'Copy'}
                      </button>
                    </span>
                  </li>
                ))}
              </ol>
              <div className="flex flex-wrap items-start gap-2">
                <button
                  type="button"
                  onClick={prepareAgentToken}
                  data-testid="prepare-agent-token"
                  className="btn btn-soft border border-[var(--color-line-strong)] bg-[var(--color-surface)] text-[var(--color-ink)]"
                >
                  Prepare agent token
                </button>
                <span>
                  Fills the API token form with exactly the three scopes a daemon needs (<code>curio:read</code>,{' '}
                  <code>curio:write</code>, <code>curio:comment</code>) and a suggested label. Create the token
                  there and give it to the daemon as its credential in place of the browser sign-in.
                </span>
              </div>
            </div>
          ) : null}
        </div>
        {agentsListMissing ? null : (
          <ul className="console-list text-sm" aria-busy={connectedAgents === null || undefined}>
            {connectedAgents === null ? <ListSkeleton label="Loading connected agents…" /> : null}
            {connectedAgents?.map((agent) => (
              <li key={agent.handle} className="console-row" data-testid="connected-agent-row">
                <span className="font-mono font-medium text-[var(--color-ink)]">@{agent.handle}</span>
                <span className={`console-pill ${agent.online ? 'is-positive' : ''}`}>
                  {agent.online ? 'online' : 'offline'}
                </span>
                {/* Presence metadata from the daemon's heartbeat; each piece is optional. */}
                {(agent.active_runs ?? 0) > 0 ? (
                  <span className="console-pill is-info" data-testid="agent-busy-badge">
                    {agent.active_runs} running
                  </span>
                ) : null}
                <span className="console-pill">{agent.runner}</span>
                {agent.model ? (
                  <span className="console-pill is-plain max-w-full truncate" title={agent.model} data-testid="agent-model">
                    {agent.model}
                  </span>
                ) : null}
                {agent.host ? (
                  <span className="font-mono text-xs text-[var(--color-muted)]" data-testid="agent-host">
                    on {agent.host}
                  </span>
                ) : null}
                {agent.catch_all ? <span className="console-pill">catch-all</span> : null}
                {agent.description ? (
                  <span className="text-xs text-[var(--color-muted)]">{agent.description}</span>
                ) : null}
                <span className="ml-auto font-mono text-xs text-[var(--color-muted)]">
                  seen {new Date(agent.last_seen_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
                <button
                  type="button"
                  disabled={removingAgent !== null}
                  onClick={() => void removeAgent(agent.handle)}
                  className="btn btn-ghost text-[var(--color-danger)]"
                  data-testid="remove-connected-agent"
                >
                  {removingAgent === agent.handle ? 'Removing…' : 'Remove'}
                </button>
              </li>
            ))}
            {connectedAgents?.length === 0 ? (
              <li className="console-empty">
                No always-on agents connected yet. Start one with <code>npx -y curio-mcp agent start</code>.
              </li>
            ) : null}
          </ul>
        )}
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.tokens}
        anchorOffset={anchorOffset}
        headingId="tokens-heading"
        title="API tokens"
        description={
          <>
            Agents authenticate with <code>Authorization: Bearer curio_…</code>. Scopes hide tools they cannot use.
          </>
        }
      >
        <form className="text-sm" onSubmit={(event) => void createToken(event)} noValidate>
          {/* The text fields share one grid row so their labels and inputs line up. The artifact-scope
              hint is a grid item of its own, in the row beneath that field, so it never makes its
              column taller and lifts that field above the others (stacked in a single column below md). */}
          <div className="grid grid-cols-1 items-start gap-x-2 gap-y-2 md:grid-cols-[auto_auto_minmax(16rem,1fr)] md:gap-y-1">
            <div className="console-field">
              <label className="console-label" htmlFor="token-name">
                Label
              </label>
              <input
                id="token-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="claude-code laptop"
                aria-invalid={tokenErrors.name ? true : undefined}
                aria-describedby={tokenErrors.name ? 'token-name-error' : undefined}
                className={tokenErrors.name ? INVALID_INPUT_CLASS : INPUT_CLASS}
              />
              {tokenErrors.name ? (
                <p id="token-name-error" role="alert" className={FIELD_ERROR_CLASS}>
                  {tokenErrors.name}
                </p>
              ) : null}
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="token-expiry">
                Expires (optional)
              </label>
              <input
                id="token-expiry"
                type="date"
                value={expiresAt}
                onChange={(event) => setExpiresAt(event.target.value)}
                aria-invalid={tokenErrors.expiry ? true : undefined}
                aria-describedby={tokenErrors.expiry ? 'token-expiry-error' : undefined}
                className={tokenErrors.expiry ? INVALID_INPUT_CLASS : INPUT_CLASS}
              />
              {tokenErrors.expiry ? (
                <p id="token-expiry-error" role="alert" className={FIELD_ERROR_CLASS}>
                  {tokenErrors.expiry}
                </p>
              ) : null}
            </div>
            <div className="console-field">
              <label className="console-label" htmlFor="token-artifact-scope">
                Only these artifacts (optional)
              </label>
              <input
                id="token-artifact-scope"
                value={artifactScopeText}
                onChange={(event) => setArtifactScopeText(event.target.value)}
                placeholder="quiet-harbor-4f2a, https://…/a/other-slug"
                aria-invalid={tokenErrors.scope ? true : undefined}
                aria-describedby={tokenErrors.scope ? 'token-artifact-scope-help token-artifact-scope-error' : 'token-artifact-scope-help'}
                className={tokenErrors.scope ? INVALID_INPUT_CLASS : INPUT_CLASS}
              />
            </div>
            <p id="token-artifact-scope-help" className="console-hint md:col-start-3">
              Slugs, <code>curio://</code> URIs, or artifact URLs, separated by commas. Leave empty for all artifacts you can access.
            </p>
            {tokenErrors.scope ? (
              <p id="token-artifact-scope-error" role="alert" className={`${FIELD_ERROR_CLASS} md:col-start-3`}>
                {tokenErrors.scope}
              </p>
            ) : null}
          </div>
          {/* Scopes and the submit button wrap together below the fields. */}
          <div className="mt-3 flex flex-wrap items-start gap-x-4 gap-y-3">
            <fieldset className="min-w-0">
              <legend className="console-label mb-1.5">Scopes</legend>
              <div className="flex flex-wrap gap-2">
                {ALL_SCOPES.map((scope) => (
                  <label key={scope} className="console-scope">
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
              </div>
            </fieldset>
            <button type="submit" disabled={creatingToken} className={`${PRIMARY_BUTTON_CLASS} self-end`}>
              {creatingToken ? 'Creating…' : 'Create token'}
            </button>
          </div>
        </form>

        {feedback.tokens ? <SectionFeedback feedback={feedback.tokens} testId="tokens-feedback" /> : null}
        {requests.tokens.error ? (
          <LoadError
            message={`API tokens did not load. ${requests.tokens.error}`}
            retrying={requests.tokens.loading}
            onRetry={() => void loadTokens()}
            testId="tokens-load-error"
          />
        ) : null}

        {newToken ? (
          <div className="console-feedback border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm" role="alert">
            <p className="font-medium">Copy this token now — it is shown once.</p>
            <code className="console-command mt-2 flex break-all">{newToken}</code>
            <div className="console-actions mt-2">
              <span aria-live="polite">
                <button
                  type="button"
                  data-testid="copy-new-token"
                  onClick={() => void copyToClipboard(newToken).then((ok) => setCopiedToken(ok))}
                  className="btn btn-primary"
                >
                  {copiedToken ? 'Copied' : 'Copy'}
                </button>
              </span>
              <button type="button" className="btn btn-soft border border-[var(--color-warning)]" onClick={() => setNewToken(null)}>
                I saved it
              </button>
            </div>
          </div>
        ) : null}

        <ListFilter
          id="token-filter"
          label="Filter API tokens"
          placeholder="Filter by label, prefix, or scope"
          value={tokenQuery}
          onChange={setTokenQuery}
          total={activeTokens.length}
          shown={visibleTokens.length}
          noun="token"
        />

        {activeTokens.length > 1 ? (
          <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
            {confirmRevokeAll ? (
              <div
                className="console-feedback flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-1.5"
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
                  className={DANGER_BUTTON_CLASS}
                >
                  {revokingAll ? 'Revoking…' : 'Confirm revoke all'}
                </button>
                <button
                  type="button"
                  disabled={revokingAll}
                  onClick={() => setConfirmRevokeAll(false)}
                  className="btn btn-soft btn-sm border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] disabled:opacity-60"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmRevokeAll(true)}
                data-testid="revoke-all-tokens-trigger"
                className="btn btn-soft border border-[var(--color-danger)] text-[var(--color-danger)]"
              >
                Revoke all
              </button>
            )}
          </div>
        ) : null}

        {tokensListMissing ? null : (
          <ul className="console-list text-sm" data-testid="active-tokens-list" aria-busy={tokens === null || undefined}>
            {tokens === null ? <ListSkeleton label="Loading API tokens…" /> : null}
            {visibleTokens.map((token) => (
              <li key={token.id} className="console-row" data-testid="active-token-row">
                <span className="font-medium">{token.name}</span>
                <code className="text-xs text-[var(--color-muted)]">curio_{token.prefix}_…</code>
                <span className="text-xs text-[var(--color-ink-soft)]">{token.scopes.join(', ')}</span>
                {token.artifact_scope ? (
                  <span className="console-pill" title={token.artifact_scope.join(', ')} data-testid="token-artifact-scope">
                    {token.artifact_scope.length === 1
                      ? `only ${token.artifact_scope[0]}`
                      : `only ${token.artifact_scope.length} artifacts`}
                  </span>
                ) : null}
                <span className="text-xs text-[var(--color-muted)]">
                  {token.last_used_at ? `last used ${new Date(token.last_used_at).toLocaleString()}` : 'never used'}
                </span>
                <button
                  type="button"
                  onClick={() => setPendingRevokeToken(token)}
                  className="btn btn-ghost ml-auto text-[var(--color-danger)]"
                >
                  Revoke
                </button>
              </li>
            ))}
            {tokens !== null && visibleTokens.length === 0 ? (
              tokenQuery.trim() ? (
                <NoMatchRow query={tokenQuery} noun="token" onClear={() => setTokenQuery('')} />
              ) : (
                <li className="console-empty">No active API tokens.</li>
              )
            ) : null}
          </ul>
        )}
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.sessions}
        anchorOffset={anchorOffset}
        headingId="sessions-heading"
        title="Active sessions"
        description="Every browser and device signed in to this account. Revoking one signs that device out immediately."
      >
        {requests.sessions.error ? (
          <LoadError
            message={`Active sessions did not load. ${requests.sessions.error}`}
            retrying={requests.sessions.loading}
            onRetry={() => void loadSessions()}
            testId="sessions-load-error"
          />
        ) : null}
        {feedback.sessions ? <SectionFeedback feedback={feedback.sessions} testId="sessions-feedback" /> : null}
        <ListFilter
          id="session-filter"
          label="Filter active sessions"
          placeholder="Filter by device, sign-in method, or IP"
          value={sessionQuery}
          onChange={setSessionQuery}
          total={activeSessions.length}
          shown={visibleSessions.length}
          noun="session"
        />
        {sessionsListMissing ? null : (
          <ul className="console-list text-sm" aria-labelledby="sessions-heading" data-testid="active-sessions-list" aria-busy={sessions === null || undefined}>
            {sessions === null ? <ListSkeleton label="Loading active sessions…" /> : null}
            {visibleSessions.map((session) => (
              <li key={session.id} className="console-row" data-testid="active-session-row">
                <span>{sessionLabel(session)}</span>
                <span className="console-pill" data-testid="session-auth-method">
                  {authMethodLabel(session.auth_method)}
                </span>
                <span className="text-xs text-[var(--color-muted)]">
                  {new Date(session.last_seen_at).toLocaleString()} · {session.ip ?? 'no ip'}
                </span>
                <button
                  type="button"
                  onClick={() => setPendingRevokeSession(session)}
                  className="btn btn-ghost ml-auto text-[var(--color-danger)]"
                >
                  Revoke
                </button>
              </li>
            ))}
            {sessions !== null && visibleSessions.length === 0 ? (
              sessionQuery.trim() ? (
                <NoMatchRow query={sessionQuery} noun="session" onClear={() => setSessionQuery('')} />
              ) : (
                <li className="console-empty" data-testid="active-sessions-empty">No active sessions.</li>
              )
            ) : null}
          </ul>
        )}
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.export}
        anchorOffset={anchorOffset}
        headingId="export-heading"
        title="Export my library"
        description="Builds a ZIP with fixed safe paths inside the no-network export worker. Every export is audited."
      >
        <p className="console-hint" data-testid="bulk-export-limits">
          One export can contain at most {BULK_EXPORT_MAX_ARTIFACTS} artifacts and 64 MiB of content. “Owned by me” holds
          the artifacts you own. “Shared with me” holds the artifacts other people shared with you that you can
          download; view-only artifacts are never included.
        </p>
        <div className="console-actions text-sm">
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
          />
          <button
            type="button"
            disabled={bulkState === 'running'}
            onClick={() => void exportLibrary()}
            className={PRIMARY_BUTTON_CLASS}
            data-testid="bulk-export"
          >
            {bulkState === 'running' ? 'Exporting…' : 'Download ZIP'}
          </button>
        </div>
        {feedback.export ? <SectionFeedback feedback={feedback.export} testId="export-feedback" /> : null}
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.approvals}
        anchorOffset={anchorOffset}
        headingId="approvals-heading"
        title="Capability approvals"
        description={
          <>
            Artifacts you allowed to use browser storage or <code>ai.complete</code>. Approvals are per artifact and
            version and bound to this browser.
          </>
        }
      >
        {feedback.approvals ? <SectionFeedback feedback={feedback.approvals} testId="approvals-feedback" /> : null}
        {approvals.length === 0 ? (
          <p className="console-empty" data-testid="approvals-empty">
            No saved approvals.
          </p>
        ) : (
          <ul className="console-list" data-testid="approval-list">
            {approvals.map((entry) => (
              <li
                key={`${entry.capability}-${entry.slug}-${entry.version}`}
                className="console-row text-sm"
                data-testid="approval-row"
                data-capability={entry.capability}
              >
                <a className="min-w-0 flex-1 truncate underline" href={`/a/${entry.slug}/v/${entry.version}`}>
                  {entry.slug}
                </a>
                <span className="console-pill is-plain">v{entry.version}</span>
                <span className="console-pill is-info" data-testid="approval-capability">
                  {entry.capability}
                </span>
                <button
                  type="button"
                  onClick={() => revokeApproval(entry)}
                  className="btn btn-ghost text-[var(--color-danger)]"
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.notifications}
        anchorOffset={anchorOffset}
        headingId="notifications-heading"
        title="Notifications"
        description="Email notifications name the artifact and the commenter only — never the comment text."
      >
        {requests.preferences.error ? (
          <LoadError
            message={`Your notification preference did not load. ${requests.preferences.error}`}
            retrying={requests.preferences.loading}
            onRetry={() => void loadPreferences()}
            testId="preferences-load-error"
          />
        ) : null}
        {feedback.notifications ? <SectionFeedback feedback={feedback.notifications} testId="notifications-feedback" /> : null}
        <label className="console-row items-start text-sm">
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
      </SettingsSection>

      <SettingsSection
        id={SECTION_IDS.aliases}
        anchorOffset={anchorOffset}
        headingId="aliases-heading"
        title="Email aliases"
        description={
          <>
            Primary: <strong className="text-[var(--color-ink)]">{primary}</strong>. Grants sent to a verified alias
            reach this account.
          </>
        }
      >
        {requests.aliases.error ? (
          <LoadError
            message={`Email aliases did not load. ${requests.aliases.error}`}
            retrying={requests.aliases.loading}
            onRetry={() => void loadAliases()}
            testId="aliases-load-error"
          />
        ) : null}
        <form className="text-sm" onSubmit={(event) => void addAlias(event)} noValidate>
          <div className="console-field min-w-0 max-w-xl">
            <label className="console-label" htmlFor="alias-email">
              Add alias
            </label>
            <div className="console-input-action">
              <input
                id="alias-email"
                type="email"
                value={aliasEmail}
                onChange={(event) => {
                  setAliasEmail(event.target.value);
                  setAliasEmailError(null);
                }}
                aria-invalid={aliasEmailError ? true : undefined}
                aria-describedby={aliasEmailError ? 'alias-email-error' : undefined}
                className={`${aliasEmailError ? INVALID_INPUT_CLASS : INPUT_CLASS} flex-1 min-w-0`}
                placeholder="also-me@example.com"
              />
              <button type="submit" disabled={addingAlias} className={NEUTRAL_BUTTON_CLASS}>
                {addingAlias ? 'Sending…' : 'Send verification'}
              </button>
            </div>
            {aliasEmailError ? (
              <p id="alias-email-error" role="alert" className={FIELD_ERROR_CLASS}>
                {aliasEmailError}
              </p>
            ) : null}
          </div>
        </form>
        {feedback.aliases ? <SectionFeedback feedback={feedback.aliases} testId="aliases-feedback" /> : null}
        {aliasesListMissing ? null : (
          <ul className="console-list text-sm" aria-busy={aliases === null || undefined}>
            {aliases === null ? <ListSkeleton label="Loading email aliases…" /> : null}
            {aliases?.map((alias) => (
              <li key={alias.email} className="console-row">
                <code className="break-all text-xs">{alias.email}</code>
                <span className="text-xs text-[var(--color-muted)]">verified {new Date(alias.verified_at).toLocaleDateString()}</span>
                <button
                  type="button"
                  disabled={removingAlias !== null}
                  onClick={() => void removeAlias(alias.email)}
                  className="btn btn-ghost ml-auto text-[var(--color-danger)]"
                >
                  {removingAlias === alias.email ? 'Removing…' : 'Remove'}
                </button>
              </li>
            ))}
            {aliases?.length === 0 ? <li className="console-empty">No aliases.</li> : null}
          </ul>
        )}
      </SettingsSection>

      <Dialog.Root
        open={pendingRevokeToken !== null}
        onOpenChange={(next) => {
          if (!next && !revokingItem) setPendingRevokeToken(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            {...revokeTokenFocus}
            data-testid="revoke-token-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="text-base font-semibold text-[var(--color-ink)]">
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
            {revokeError ? (
              <p role="alert" className="mt-4 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">
                {revokeError}
              </p>
            ) : null}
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
            {...revokeSessionFocus}
            data-testid="revoke-session-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="text-base font-semibold text-[var(--color-ink)]">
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
            {revokeError ? (
              <p role="alert" className="mt-4 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">
                {revokeError}
              </p>
            ) : null}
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
