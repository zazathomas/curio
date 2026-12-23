/**
 * Human auth routes (AUTH-1..AUTH-4). `GET /auth/verify` is strictly read-only: it renders a
 * confirmation form and never consumes or mutates the token (AUTH-2).
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import {
  authModeSupportsMagicLink,
  type AuthMode,
} from '../config.js';
import type { Actor, AppEnv } from '../context.js';
import type { AppConfig } from '../config.js';
import { recordAudit } from '../services/audit.js';
import type { AuthService } from '../services/auth.js';
import type { EmailService } from '../services/email.js';
import { checkRateLimit, RATE_LIMITS, type RateLimiter } from '../middleware/rateLimit.js';
import { clientIp } from '../middleware/auth.js';
import { VERIFY_AUTOSUBMIT_SCRIPT } from '../middleware/security.js';
import { localLoginRequestSchema, magicLinkRequestSchema } from '@curio/shared';
import { emailRequiresSso, type PolicyService } from '../services/policy.js';
import { renderServerErrorHtml } from './errorHtml.js';
import type { Logger } from '../logger.js';
import { isLoopbackHost } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';

export interface AuthRouteDeps {
  config: AppConfig;
  repo: Repo;
  auth: AuthService;
  email: EmailService;
  policy: PolicyService;
  limiter: RateLimiter;
  logger: Logger;
  /** Active identity plugin (AUTH-6); drives the sign-in surface. */
  identityPlugin?: CurioIdentityPlugin | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Minimal scanner-safe confirmation page: a POST form plus a single auto-submit.
 * No cookies are required, and prefetching this URL cannot consume the token.
 */
export function verifyPage(token: string, valid: boolean, message?: string): string {
  if (!valid) {
    return renderServerErrorHtml({
      code: 'ERR_400',
      title: 'Continue to Curio',
      headline: 'Continue to Curio',
      message: message ?? 'This sign-in link is invalid or has already been used.',
      primaryHref: '/auth/signin',
      primaryLabel: 'Request a new link',
      secondaryHref: '/',
      secondaryLabel: '← Library',
    });
  }
  const safeToken = escapeHtml(token);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Continue to Curio</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#f6f6f7; color:#16181d; font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { background:#fff; border:1px solid #e5e7eb; border-radius:14px; padding:28px 32px; max-width:420px; box-shadow:0 1px 2px rgba(16,24,40,.06); }
  h1 { font-size:18px; margin:0 0 8px; }
  p { font-size:14px; line-height:1.55; color:#4b5563; margin:0 0 16px; }
  button { width:100%; padding:11px 16px; border-radius:9px; border:0; background:#16181d; color:#fff; font-size:14px; font-weight:600; cursor:pointer; }
  button:hover { background:#2a2d34; }
  .error { color:#b42318; }
</style></head>
<body><main>
  <h1>Continue to Curio</h1>
  ${
    valid
      ? `<p>Click the button below to finish signing in. If the button does not appear, enable JavaScript or press Enter.</p>
  <form method="POST" action="/auth/verify">
    <input type="hidden" name="token" value="${safeToken}">
    <button type="submit">Continue to sign in</button>
  </form>
  <script>${VERIFY_AUTOSUBMIT_SCRIPT}</script>`
      : `<p class="error">${escapeHtml(message ?? 'This sign-in link is invalid or has already been used.')}</p>
  <p><a href="/auth/signin">Request a new link</a></p>`
  }
</main></body></html>`;
}

type LinkFailureReason = 'invalid' | 'used' | 'expired' | 'sso_required' | 'deactivated';

const LINK_FAILURE_MESSAGES: Record<LinkFailureReason, string> = {
  invalid: 'This sign-in link is invalid. Request a new one.',
  used: 'This sign-in link has already been used. Request a new one.',
  expired: 'This sign-in link has expired. Request a new one.',
  sso_required: 'This address signs in with your organization account. Go to the sign-in page and choose single sign-on.',
  // The holder of a live link owns the inbox, so naming the deactivation reveals nothing
  // they do not already know, and it tells them who to ask for access.
  deactivated: 'This account was deactivated by an administrator. Ask an operator to reactivate it.',
};

function linkFailureMessage(reason: LinkFailureReason): string {
  return LINK_FAILURE_MESSAGES[reason];
}

/**
 * Peer address from the socket, never from `X-Forwarded-For` or `Host` — those are caller
 * controlled, so trusting them would let any remote client claim to be 127.0.0.1.
 * Returns null when the adapter exposes no socket info (in-process tests).
 */
function peerAddress(c: Context<AppEnv>): string | null {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

export function authRoutes(deps: AuthRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { config, auth, limiter } = deps;

  const modes: AuthMode[] = [];
  if (authModeSupportsMagicLink(config.AUTH_MODE)) modes.push('magic_link');
  if (config.AUTH_MODE === 'oidc' || config.AUTH_MODE === 'hybrid') modes.push('oidc');
  if (config.AUTH_MODE === 'local') modes.push('local');
  // AUTH-6: plugin-only deployments have no password or magic-link form to show.
  if (deps.identityPlugin && !config.authPluginHybrid) modes.push('plugin');

  app.get('/auth/config', async (c) => {
    // UI-UX U2: workspace branding is public metadata only — no secrets, no policy detail.
    const policyValues = await deps.policy.get();
    return c.json({
      auth_mode: config.AUTH_MODE,
      modes,
      local_auto_login: config.AUTH_MODE === 'local' && config.LOCAL_DEV_AUTO_LOGIN,
      base_url: config.baseUrl,
      plugin_name: deps.identityPlugin?.name ?? null,
      plugin_hybrid: config.authPluginHybrid,
      branding: {
        name: policyValues.BRAND_NAME,
        banner_text: policyValues.BRAND_BANNER_TEXT,
        banner_tone: policyValues.BRAND_BANNER_TONE,
        logo_url: policyValues.BRAND_LOGO_URL,
        favicon_url: policyValues.BRAND_FAVICON_URL,
      },
    });
  });

  /** Uniform response regardless of account existence (AC-8). */
  app.post('/auth/magic-link', async (c) => {
    const ip = clientIp(c);
    const body = await c.req.json().catch(() => ({}));
    const parsed = magicLinkRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: 'Enter a valid email address.' }, 400);
    }
    const { email, artifact_id: artifactId } = parsed.data;

    const ipLimit = checkRateLimit(limiter, RATE_LIMITS.magicLinkIp, ip ?? 'unknown');
    const emailLimit = checkRateLimit(limiter, RATE_LIMITS.magicLinkEmail, email);
    const artifactLimit = artifactId
      ? checkRateLimit(limiter, RATE_LIMITS.magicLinkArtifact, artifactId)
      : null;
    const denial = ipLimit ?? emailLimit ?? artifactLimit;
    if (denial) {
      await recordAudit(deps.repo, {
        ts: Date.now(),
        actorType: 'anonymous',
        action: 'auth.rate_limited',
        targetEmail: email,
        ip,
        details: { rule: denial.rule, limit: denial.limit },
      }).catch(() => undefined);
      c.header('Retry-After', String(denial.retryAfterSeconds));
      return c.json({ error: 'rate_limited', retry_after: denial.retryAfterSeconds }, 429);
    }

    // Uniform response: never reveal that this deployment does not use magic links for
    // a given address, that the address is SSO-only (AUTH-7), or account existence (AC-8).
    if (!authModeSupportsMagicLink(config.AUTH_MODE)) {
      return c.json({ ok: true, message: 'Check your email for a sign-in link.' });
    }
    const policyValues = await deps.policy.get();
    if (emailRequiresSso(email, policyValues.POLICY_SSO_DOMAINS)) {
      return c.json({ ok: true, message: 'Check your email for a sign-in link.' });
    }
    // A deactivated account gets no link and the same answer as every other address (AC-7/AC-8).
    if (await auth.isAccountDeactivated(email)) {
      return c.json({ ok: true, message: 'Check your email for a sign-in link.' });
    }

    const issued = await auth.issueMagicLink({
      email,
      purpose: 'signin',
      artifactId: artifactId ?? null,
      ip,
      userAgent: c.req.header('user-agent') ?? null,
    });
    try {
      await deps.email.send(
        deps.email.magicLink({
          to: email,
          link: issued.link,
          ttlMinutes: config.MAGIC_LINK_TTL_MINUTES,
          purpose: 'signin',
        }),
      );
    } catch (error) {
      // Delivery failures must not leak account existence; the link hash is already stored.
      deps.logger.warn('magic_link_delivery_failed', { message: (error as Error).message });
      await recordAudit(deps.repo, {
        ts: Date.now(),
        actorType: 'system',
        action: 'auth.magic_link_delivery_failed',
        targetEmail: email,
        ip,
        details: { message: (error as Error).message.slice(0, 200) },
      }).catch(() => undefined);
    }
    return c.json({ ok: true, message: 'Check your email for a sign-in link.' });
  });

  /** Read-only: renders the confirmation form, never consumes the token (AUTH-2). */
  app.get('/auth/verify', async (c) => {
    const token = c.req.query('token') ?? '';
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    if (!token) {
      return c.html(verifyPage('', false, 'This sign-in link is missing its token.'), 400);
    }
    const link = await auth.peekMagicLink(token);
    const valid = Boolean(link && link.usedAt === null && link.expiresAt > Date.now());
    if (!valid) {
      return c.html(verifyPage('', false), 400);
    }
    return c.html(verifyPage(token, true));
  });

  /** The only route that redeems a magic link. */
  app.post('/auth/verify', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    let token: string;
    if (contentType.includes('application/json')) {
      const body = await c.req.json().catch(() => ({}));
      token = typeof (body as { token?: unknown }).token === 'string' ? (body as { token: string }).token : '';
    } else {
      const form = await c.req.formData().catch(() => null);
      const value = form?.get('token');
      token = typeof value === 'string' ? value : '';
    }
    const ip = clientIp(c);
    const userAgent = c.req.header('user-agent') ?? null;
    const existingCookie = getCookie(c, 'curio_session');
    const existing = existingCookie ? await auth.authenticateSession(existingCookie) : null;

    const result = await auth.redeemMagicLink(token, { ip, userAgent }, existing?.session.id ?? null);
    if (!result.ok) {
      const message = linkFailureMessage(result.reason);
      if (contentType.includes('application/json')) {
        return c.json({ error: 'invalid_token', reason: result.reason, message }, 400);
      }
      c.header('Cache-Control', 'no-store');
      return c.html(verifyPage('', false, message), 400);
    }

    const cookie = deps.auth.sessionCookie(result.sessionToken);
    setCookie(c, cookie.name, cookie.value, {
      maxAge: cookie.maxAgeSeconds,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: 'lax',
      path: cookie.path,
    });
    if (contentType.includes('application/json')) {
      return c.json({
        ok: true,
        redirect_to: result.redirectTo,
        activated_grants: result.activatedGrants,
      });
    }
    return c.redirect(result.redirectTo, 303);
  });

  /** Local dev sign-in (loopback only unless explicitly allowed) (AUTH-1.3). */
  app.post('/auth/local-login', async (c) => {
    if (config.AUTH_MODE !== 'local') {
      return c.json({ error: 'not_enabled', message: 'Local sign-in is only available when AUTH_MODE=local.' }, 404);
    }
    // Only the real socket peer counts. `X-Forwarded-For` and `Host` are caller-supplied,
    // so a server bound to 0.0.0.0 must not read them as proof of a local connection.
    // When the adapter exposes no socket (in-process tests) fall back to the bind address.
    const peer = peerAddress(c);
    const loopback = peer === null ? isLoopbackHost(config.host) : isLoopbackHost(peer);
    if (!loopback && !config.ALLOW_NON_LOOPBACK_LOCAL_AUTH) {
      return c.json(
        {
          error: 'not_allowed',
          message:
            'Local sign-in requires a loopback connection. Bind HOST=127.0.0.1 and connect from 127.0.0.1, or set ALLOW_NON_LOOPBACK_LOCAL_AUTH=true if you accept the risk (containers see the bridge gateway address, not loopback).',
        },
        403,
      );
    }
    // Missing/empty body parses as `{}` and falls back to the configured dev user. Anything else
    // must be exactly `{ email?: string }`: no unknown keys, no non-string values.
    const body = await c.req.json().catch(() => ({}));
    const parsed = localLoginRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: 'Enter a valid email address.' }, 400);
    }
    const result = await deps.auth.localLogin(parsed.data.email, {
      ip: clientIp(c),
      userAgent: c.req.header('user-agent') ?? null,
    });
    const cookie = deps.auth.sessionCookie(result.token);
    setCookie(c, cookie.name, cookie.value, {
      maxAge: cookie.maxAgeSeconds,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: 'lax',
      path: cookie.path,
    });
    const actor: Actor = {
      kind: 'human',
      userId: result.user.id,
      email: result.user.email,
      user: result.user,
      scopes: [],
      artifactScope: null,
      tokenId: null,
      tokenName: null,
      sessionId: result.session.id,
      clientSessionId: null,
      clientName: 'web',
      via: 'web',
      authSource: 'session',
      groups: [],
      ip: null,
      userAgent: null,
    };
    return c.json({ ok: true, user: { email: actor.email, is_operator: result.user.isOperator }, redirect_to: '/' });
  });

  app.post('/auth/logout', async (c) => {
    const cookie = getCookie(c, 'curio_session');
    if (cookie) {
      const resolved = await auth.authenticateSession(cookie);
      if (resolved) {
        await auth.revokeSessionById(resolved.user, resolved.session.id);
      }
    }
    deleteCookie(c, 'curio_session', { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/auth/oidc/login', async (c) => {
    if (config.AUTH_MODE !== 'oidc' && config.AUTH_MODE !== 'hybrid') {
      return c.json({ error: 'not_enabled' }, 404);
    }
    try {
      const { url, stateCookie } = await auth.oidcAuthorizationUrl();
      setCookie(c, 'curio_oidc', stateCookie, {
        httpOnly: true,
        secure: config.baseUrl.startsWith('https://'),
        sameSite: 'lax',
        path: '/auth/oidc',
        maxAge: 600,
      });
      return c.redirect(url, 302);
    } catch (error) {
      deps.logger.error('oidc_start_failed', { message: (error as Error).message });
      return c.json({ error: 'oidc_unavailable', message: 'OIDC discovery failed.' }, 503);
    }
  });

  app.get('/auth/oidc/callback', async (c) => {
    if (config.AUTH_MODE !== 'oidc' && config.AUTH_MODE !== 'hybrid') {
      return c.json({ error: 'not_enabled' }, 404);
    }
    // Match the redirect URI sent at login, even when TLS terminates at the proxy.
    const callbackUrl = new URL(`${config.baseUrl}/auth/oidc/callback`);
    callbackUrl.search = new URL(c.req.url).search;
    const result = await auth.oidcCallback(
      callbackUrl.href,
      getCookie(c, 'curio_oidc'),
      { ip: clientIp(c), userAgent: c.req.header('user-agent') ?? null },
    );
    deleteCookie(c, 'curio_oidc', { path: '/auth/oidc' });
    if (!result.ok) {
      return c.redirect('/auth/signin?error=oidc', 303);
    }
    const cookie = deps.auth.sessionCookie(result.token);
    setCookie(c, cookie.name, cookie.value, {
      maxAge: cookie.maxAgeSeconds,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: 'lax',
      path: cookie.path,
    });
    return c.redirect('/', 303);
  });

  return app;
}
