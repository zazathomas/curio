import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, type MeResponse } from '../lib/api';

export interface SignInPageProps {
  me: MeResponse | null;
  onSignedIn: () => Promise<void> | void;
}

/** Loose email shape check for inline validation; the server remains the authority. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Post-sign-in destination from `?next=`. OAuth/device approvals and magic links set it, and only
 * a same-origin absolute path is accepted: `//evil.example.com`, `https://evil.example.com` and
 * the `/\evil.example.com` shorthand all fall back to the library, so the parameter can never
 * become an open redirect.
 */
export function safeNextPath(search: string): string {
  const next = new URLSearchParams(search).get('next');
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  return next;
}

/**
 * Sign-in page (WEB-1). Feedback is uniform: the magic-link form never reveals whether an
 * address has an account (AC-8).
 */
export function SignInPage({ me, onSignedIn }: SignInPageProps) {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modes, setModes] = useState<string[]>([]);
  const [localAutoLogin, setLocalAutoLogin] = useState(false);
  const [pluginName, setPluginName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read once per render so the redirect after sign-in and the authenticated redirect agree.
  const nextPath = safeNextPath(window.location.search);

  useEffect(() => {
    api
      .authConfig()
      .then((config) => {
        setModes(config.modes);
        setLocalAutoLogin(config.local_auto_login);
        setPluginName(config.plugin_name ?? null);
      })
      .catch(() => setModes(['magic_link']));
  }, []);

  useEffect(() => {
    // Sign-in already completed elsewhere (or `onSignedIn` refreshed `me` before `localLogin`
    // could navigate): land on the requested destination, never on `/`.
    if (me?.authenticated) navigate(nextPath, { replace: true });
  }, [me, navigate, nextPath]);

  const submitMagicLink = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    const address = email.trim();
    if (!EMAIL_RE.test(address)) {
      setEmailError('Enter a valid email address, like you@example.com.');
      return;
    }
    setEmailError(null);
    setBusy(true);
    try {
      await api.requestMagicLink(address);
      setMessage('Check your email for a sign-in link.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError('Too many requests. Wait a few minutes and try again.');
      } else {
        setError('Could not start sign-in. Try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const localLogin = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.localLogin(email || undefined);
      await onSignedIn();
      navigate(nextPath, { replace: true });
    } catch (err) {
      // The server explains its own refusal (`400` invalid address, `403` non-loopback request);
      // collapsing those into one generic sentence hides the only actionable part.
      setError(
        err instanceof ApiError && err.message
          ? err.message
          : 'Local sign-in is not available in this browser session.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-md">
      <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-8">
        <h1 className="font-mono text-2xl text-[var(--color-ink)]">Sign in to Curio</h1>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Curio is private by default. Use a sign-in link, your team identity provider, or local dev mode.
        </p>

        {modes.includes('plugin') && pluginName ? (
          <div
            className="mt-6 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-sm"
            data-testid="plugin-signin"
          >
            <p className="font-medium">Sign-in is handled by {pluginName}</p>
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              Curio trusts the identity your gateway or tailnet already verified. Open this URL through{' '}
              {pluginName} and you will be signed in automatically. Password and magic-link sign-in are
              disabled on this deployment.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-2 border border-[var(--color-line)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            >
              Reload
            </button>
          </div>
        ) : null}

        {modes.includes('magic_link') ? (
          <form
            className="mt-6 space-y-3"
            // Validate inline instead of letting the browser's native bubble swallow the
            // described-by / aria-invalid state screen readers rely on.
            noValidate
            onSubmit={(event) => void submitMagicLink(event)}
          >
            <label className="block text-sm font-medium" htmlFor="signin-email">
              Email address
            </label>
            <input
              id="signin-email"
              type="email"
              autoComplete="email"
              value={email}
              aria-invalid={emailError ? true : undefined}
              aria-describedby={emailError ? 'signin-email-error' : undefined}
              onChange={(event) => {
                setEmail(event.target.value);
                if (emailError) setEmailError(null);
              }}
              className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)]"
              placeholder="you@example.com"
            />
            {emailError ? (
              <p id="signin-email-error" role="alert" className="text-sm text-[var(--color-danger)]">
                {emailError}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={busy}
              className="w-full border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
            >
              Send sign-in link
            </button>
          </form>
        ) : null}

        {message ? (
          <p className="mt-4 border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]" role="status">
            {message}
          </p>
        ) : null}
        {error ? (
          <p className="mt-4 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        {modes.includes('oidc') ? (
          <a
            className="mt-4 block w-full border border-[var(--color-line)] px-3 py-2 text-center text-sm font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            href="/auth/oidc/login"
          >
            Continue with SSO
          </a>
        ) : null}

        {modes.includes('local') ? (
          <div className="mt-6 border border-dashed border-[var(--color-line-strong)] p-3">
            <p className="text-xs text-[var(--color-muted)]">
              {localAutoLogin
                ? 'Local dev mode signs you in automatically on loopback.'
                : 'Local dev mode: sign in without email (loopback only).'}
            </p>
            <button
              type="button"
              onClick={() => void localLogin()}
              disabled={busy}
              className="mt-2 w-full border border-[var(--color-line)] px-3 py-2 text-sm font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
            >
              Continue as local developer
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
