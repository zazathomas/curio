/**
 * OAuth 2.1 authorization server surface (AI-1, AI-3).
 *
 * Discovery (RFC 9728 / RFC 8414), dynamic client registration (RFC 7591), authorization
 * code + PKCE S256, the device authorization grant (RFC 8628), and token exchange with
 * rotating refresh tokens. Browser consent pages only render on GET; all state changes
 * happen on same-origin POSTs.
 */

import { Hono, type Context } from 'hono';
import type { AppEnv } from '../context.js';
import type { AppConfig } from '../config.js';
import { OAuthError, OAuthService, OAUTH_SCOPES, type AuthorizedClient } from '../services/oauth.js';
import { isLoopbackHttpRedirect } from '../services/clientMetadata.js';
import { invalidRequest, authenticationRequired } from '../services/errors.js';
import { clientIp } from '../middleware/auth.js';
import { renderServerErrorHtml } from './errorHtml.js';

export interface OAuthRouteDeps {
  config: AppConfig;
  oauth: OAuthService;
}

/** RFC 9728 protected-resource metadata shared by the root and `/mcp` path forms. */
function protectedResourceDocument(baseUrl: string, resource: string) {
  return {
    resource,
    authorization_servers: [baseUrl],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_documentation: `${baseUrl}/.well-known/security.txt`,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function readParams(c: Context<AppEnv>): Promise<Record<string, string>> {
  const contentType = c.req.header('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(json).map(([key, value]) => [
        key,
        typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value),
      ]),
    );
  }
  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : '']),
  );
}

function oauthErrorResponse(c: Context<AppEnv>, error: unknown): Response {
  if (error instanceof OAuthError) {
    return c.json(
      { error: error.code, error_description: error.message },
      error.status as 400,
      { 'Cache-Control': 'no-store' },
    );
  }
  throw error;
}

const DEVICE_DECISIONS = [
  { label: 'Approve device', value: 'approve' },
  { label: 'Deny', value: 'deny' },
];

function consentPage(input: {
  title: string;
  description: string;
  action: string;
  hidden: Record<string, string>;
  decisions: { label: string; value: string }[];
  extraFields?: string;
}): string {
  const hidden = Object.entries(input.hidden)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n');
  const buttons = input.decisions
    .map(
      (decision) =>
        `<button type="submit" name="decision" value="${escapeHtml(decision.value)}">${escapeHtml(decision.label)}</button>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)} · Curio</title>
<style>
  body{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#111827}
  main{background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:28px;max-width:26rem;box-shadow:0 8px 24px rgba(15,23,42,.06)}
  h1{font-size:1.1rem;margin:0 0 .5rem}
  p{font-size:.9rem;color:#4b5563;line-height:1.5}
  button{font:inherit;padding:.55rem 1rem;border-radius:.6rem;border:1px solid #d1d5db;background:#fff;cursor:pointer;margin-right:.5rem}
  button:first-of-type{background:#111827;color:#fff;border-color:#111827}
  input[type=text]{box-sizing:border-box;font:inherit;width:100%;padding:.55rem .7rem;border:1px solid #d1d5db;border-radius:.6rem;margin:.5rem 0 1rem}
  code{background:#f3f4f6;padding:.1rem .35rem;border-radius:.3rem}
</style></head>
<body><main>
<h1>${escapeHtml(input.title)}</h1>
<p>${input.description}</p>
<form method="POST" action="${escapeHtml(input.action)}">
${input.extraFields ?? ''}
${hidden}
${buttons}
</form>
</main></body></html>`;
}

/**
 * Browser-facing consent POSTs are same-origin only. Session cookies are SameSite=Lax, so a
 * foreign site cannot drive them today; rejecting a mismatched Origin outright keeps that
 * property if the cookie policy ever loosens.
 */
function crossOriginRejection(c: Context<AppEnv>, baseUrl: string): Response | null {
  const reject = (): Response =>
    c.json(
      { error: 'invalid_origin', message: 'Cross-origin consent submissions are rejected.' },
      403,
      { 'Cache-Control': 'no-store' },
    );
  const origin = c.req.header('origin');
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  // Every browser sends Origin on a POST and modern ones send Sec-Fetch-Site; a request with
  // neither did not come from a browser form and must not be allowed to consent on a cookie.
  if (!origin) {
    return secFetchSite === 'same-origin' || secFetchSite === 'none' ? null : reject();
  }
  // BASE_URL is validated at startup, so parsing cannot fail in practice; fall back to the raw
  // value rather than throwing out of a security check.
  let expected: string;
  try {
    expected = new URL(baseUrl).origin;
  } catch {
    expected = baseUrl;
  }
  if (origin !== expected) return reject();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return reject();
  return null;
}

/** Inline 400 for an authorization request that must not be redirected anywhere. */
function authorizeErrorPage(c: Context<AppEnv>, message: string): Response {
  return c.html(
    renderServerErrorHtml({
      code: 'ERR_400',
      title: 'Invalid authorization request',
      headline: 'Invalid authorization request',
      message,
      primaryHref: '/',
      primaryLabel: '← Back to library',
    }),
    400,
    { 'Cache-Control': 'no-store' },
  );
}

export function oauthRoutes(deps: OAuthRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const base = deps.config.baseUrl;

  app.get('/.well-known/oauth-protected-resource', (c) =>
    c.json(protectedResourceDocument(base, base), 200, { 'Cache-Control': 'public, max-age=300' }),
  );

  app.get('/.well-known/oauth-protected-resource/mcp', (c) =>
    c.json(protectedResourceDocument(base, `${base}/mcp`), 200, { 'Cache-Control': 'public, max-age=300' }),
  );

  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json(
      {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        device_authorization_endpoint: `${base}/oauth/device`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:device_code',
        ],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
        ...(deps.config.OAUTH_CLIENT_METADATA_ENABLED ? { client_id_metadata_document_supported: true } : {}),
        scopes_supported: [...OAUTH_SCOPES],
        service_documentation: `${base}/.well-known/security.txt`,
      },
      200,
      { 'Cache-Control': 'public, max-age=300' },
    ),
  );

  app.post('/oauth/register', async (c) => {
    const params = await readParams(c);
    let redirectUris: string[] = [];
    if (typeof params.redirect_uris === 'string' && params.redirect_uris.length > 0) {
      redirectUris = params.redirect_uris.split(/[\s,]+/).filter((value) => value.length > 0);
    }
    if (redirectUris.length === 0) throw invalidRequest('redirect_uris is required.');
    try {
      const client = await deps.oauth.registerClient({
        clientName: params.client_name ?? 'Curio client',
        redirectUris,
      });
      return c.json(
        {
          client_id: client.id,
          client_id_issued_at: Math.floor(client.createdAt / 1000),
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          grant_types: client.grantTypes,
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        201,
        { 'Cache-Control': 'no-store' },
      );
    } catch (error) {
      return oauthErrorResponse(c, error);
    }
  });

  /** GET renders consent only; it never creates a code (scanner-safe, like magic links). */
  app.get('/oauth/authorize', async (c) => {
    const actor = c.get('actor');
    const query = Object.fromEntries(new URL(c.req.url).searchParams);
    const original = `${new URL(c.req.url).pathname}${new URL(c.req.url).search}`;
    if (!actor.userId || actor.via !== 'web') {
      return c.redirect(`/auth/signin?next=${encodeURIComponent(original)}`, 303);
    }
    if (query.response_type !== 'code') {
      return c.html(
        consentPage({
          title: 'Unsupported request',
          description: 'Curio only supports the authorization code flow with PKCE.',
          action: '/oauth/authorize',
          hidden: {},
          decisions: [],
        }),
        400,
      );
    }
    if (!query.client_id || !query.redirect_uri || !query.code_challenge) {
      return c.html(
        consentPage({
          title: 'Invalid authorization request',
          description: 'client_id, redirect_uri, and code_challenge are required.',
          action: '/oauth/authorize',
          hidden: {},
          decisions: [],
        }),
        400,
      );
    }
    if ((query.code_challenge_method ?? '') !== 'S256') {
      return c.html(
        consentPage({
          title: 'Unsupported PKCE method',
          description: 'Use code_challenge_method=S256.',
          action: '/oauth/authorize',
          hidden: {},
          decisions: [],
        }),
        400,
      );
    }
    let client: AuthorizedClient;
    try {
      client = await deps.oauth.resolveAuthorizeClient({
        userId: actor.userId,
        clientId: query.client_id,
        redirectUri: query.redirect_uri,
      });
    } catch (error) {
      return oauthErrorResponse(c, error);
    }
    const scopes = typeof query.scope === 'string' && query.scope.length > 0 ? query.scope : 'curio:read';
    const artifactScope = query.artifact_scope ?? '';
    // Browsers apply CSP `form-action` to 302 redirect targets of <form method="POST">.
    // Allow only `'self'` plus the already-validated redirect_uri origin/scheme so Approve/Deny
    // redirects to localhost CLI callbacks or OAuth clients are never blocked by `form-action 'self'`.
    const parsedRedirect = new URL(query.redirect_uri);
    const redirectFormAction =
      parsedRedirect.protocol === 'http:' || parsedRedirect.protocol === 'https:'
        ? parsedRedirect.origin
        : parsedRedirect.protocol;
    const consentCsp = [
      `default-src 'none'`,
      `style-src 'unsafe-inline'`,
      `frame-ancestors 'none'`,
      `base-uri 'self'`,
      `object-src 'none'`,
      `form-action 'self' ${redirectFormAction}`,
    ].join('; ');
    const cimdHost = client.host;
    // Registered clients keep the original page; CIMD clients show the client_id host as
    // the verified part and label the document's name as self-reported.
    const consentTitle = cimdHost !== null ? `Authorize ${cimdHost}` : `Authorize ${client.clientName}`;
    const consentDescription =
      cimdHost !== null
        ? [
            `<strong>${escapeHtml(cimdHost)}</strong> is the verified host from the client_id URL.`,
            `The client calls itself <strong>${escapeHtml(client.clientName)}</strong> (self-reported, not verified).`,
            `${escapeHtml(actor.email ?? 'This account')} is signing in with scopes <code>${escapeHtml(scopes)}</code>.`,
            ...(isLoopbackHttpRedirect(query.redirect_uri)
              ? [
                  '<strong>Warning:</strong> the redirect goes to a loopback address on this computer, so any program on this computer could be asking for access.',
                ]
              : []),
          ].join(' ')
        : `${escapeHtml(actor.email ?? 'This account')} is signing in to <strong>${escapeHtml(client.clientName)}</strong> with scopes <code>${escapeHtml(scopes)}</code>.`;
    return c.html(
      consentPage({
        title: consentTitle,
        description: consentDescription,
        action: '/oauth/authorize',
        hidden: {
          response_type: 'code',
          client_id: query.client_id,
          redirect_uri: query.redirect_uri,
          code_challenge: query.code_challenge,
          code_challenge_method: 'S256',
          state: query.state ?? '',
          scope: scopes,
          artifact_scope: artifactScope,
        },
        decisions: [
          { label: 'Approve', value: 'approve' },
          { label: 'Deny', value: 'deny' },
        ],
      }),
      200,
      {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': consentCsp,
      },
    );
  });

  app.post('/oauth/authorize', async (c) => {
    const crossOrigin = crossOriginRejection(c, base);
    if (crossOrigin) return crossOrigin;
    const actor = c.get('actor');
    if (!actor.userId || !actor.user || actor.via !== 'web') throw authenticationRequired();
    const params = await readParams(c);
    const redirectUri = params.redirect_uri ?? '';
    const clientId = params.client_id ?? '';
    // RFC 6749 §4.1.2.1: validate the client registration and the exact redirect_uri before
    // emitting *any* redirect, including the `deny` and error paths. Redirecting first would
    // turn this endpoint into an open redirector. CIMD documents are re-resolved and their
    // redirect_uris re-validated here, never trusted from the form's hidden fields.
    let client: AuthorizedClient;
    try {
      client = await deps.oauth.resolveAuthorizeClient({
        userId: actor.userId,
        clientId,
        redirectUri,
      });
    } catch (error) {
      if (error instanceof OAuthError) {
        // Rate limits answer a uniform JSON 429 instead of a redirect.
        if (error.status === 429) return oauthErrorResponse(c, error);
        return authorizeErrorPage(c, error.message);
      }
      throw error;
    }
    // The consent form echoes the GET's response_type; re-check it here so a tampered POST
    // cannot mint a code for a flow the GET already refused.
    if (params.response_type !== 'code') {
      return authorizeErrorPage(c, 'response_type must be "code".');
    }
    let redirectTarget: URL;
    try {
      redirectTarget = new URL(redirectUri);
    } catch {
      return authorizeErrorPage(c, 'redirect_uri must be an absolute URL.');
    }
    // RFC 9207: every authorization response (success, deny, error) names the issuer.
    const redirectUrl = (extra: Record<string, string>): string => {
      const url = new URL(redirectTarget.toString());
      for (const [key, value] of Object.entries(extra)) if (value.length > 0) url.searchParams.set(key, value);
      url.searchParams.set('iss', base);
      return url.toString();
    };
    if (params.decision === 'deny') {
      return c.redirect(redirectUrl({ error: 'access_denied', state: params.state ?? '' }), 303);
    }
    try {
      const scopes = deps.oauth.parseScopes(params.scope, actor.user);
      const artifactScope = deps.oauth.parseArtifactScope(params.artifact_scope);
      const code = await deps.oauth.createAuthCode({
        clientId,
        redirectUri,
        scopes,
        artifactScope,
        codeChallenge: params.code_challenge ?? '',
        user: actor.user,
        client,
      });
      return c.redirect(redirectUrl({ code, state: params.state ?? '' }), 303);
    } catch (error) {
      if (error instanceof OAuthError) {
        return c.redirect(redirectUrl({ error: error.code, error_description: error.message, state: params.state ?? '' }), 303);
      }
      throw error;
    }
  });

  app.post('/oauth/token', async (c) => {
    const params = await readParams(c);
    // AUTH-3: device + IP feed the new-session security alert.
    const context = { userAgent: c.req.header('user-agent') ?? null, ip: clientIp(c) };
    try {
      const grantType = params.grant_type ?? '';
      if (grantType === 'authorization_code') {
        const tokens = await deps.oauth.exchangeCode({
          clientId: params.client_id ?? '',
          code: params.code ?? '',
          redirectUri: params.redirect_uri ?? '',
          codeVerifier: params.code_verifier ?? '',
          context,
        });
        return c.json(tokens, 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
      }
      if (grantType === 'refresh_token') {
        const tokens = await deps.oauth.exchangeRefresh({
          clientId: params.client_id ?? '',
          refreshToken: params.refresh_token ?? '',
        });
        return c.json(tokens, 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
      }
      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        const tokens = await deps.oauth.pollDevice({
          clientId: params.client_id ?? '',
          deviceCode: params.device_code ?? '',
          context,
        });
        return c.json(tokens, 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
      }
      throw new OAuthError('unsupported_grant_type', `Grant type "${grantType}" is not supported.`);
    } catch (error) {
      return oauthErrorResponse(c, error);
    }
  });

  /**
   * Device authorization request (RFC 8628): no user session required. The metadata
   * advertises this path as `device_authorization_endpoint`; `/oauth/device/code` is kept
   * as an alias for clients that used the older path.
   */
  const issueDeviceCode = async (c: Context<AppEnv>): Promise<Response> => {
    const params = await readParams(c);
    try {
      const client = await deps.oauth.requireClient(params.client_id ?? '');
      const scopes = deps.oauth.parseScopes(params.scope, {
        id: '',
        email: '',
        displayName: null,
        createdAt: 0,
        lastSeenAt: null,
        isOperator: false,
        commentNotifications: false,
        deactivatedAt: null,
      });
      const artifactScope = deps.oauth.parseArtifactScope(params.artifact_scope);
      const device = await deps.oauth.startDevice({ clientId: client.id, scopes, artifactScope });
      return c.json(device, 200, { 'Cache-Control': 'no-store' });
    } catch (error) {
      return oauthErrorResponse(c, error);
    }
  };

  app.post('/oauth/device', (c) => issueDeviceCode(c));
  app.post('/oauth/device/code', (c) => issueDeviceCode(c));

  app.get('/device', async (c) => {
    const actor = c.get('actor');
    const userCode = new URL(c.req.url).searchParams.get('user_code') ?? '';
    const original = `${new URL(c.req.url).pathname}${new URL(c.req.url).search}`;
    if (!actor.userId || actor.via !== 'web') {
      return c.redirect(`/auth/signin?next=${encodeURIComponent(original)}`, 303);
    }
    return c.html(
      consentPage({
        title: 'Connect a device',
        description:
          'Enter the code shown in your terminal to sign that device in. Only approve codes you requested.',
        action: '/device',
        hidden: {},
        decisions: DEVICE_DECISIONS,
        extraFields: `<label for="user_code">Code</label><input id="user_code" name="user_code" type="text" value="${escapeHtml(userCode)}" autocomplete="one-time-code" required>`,
      }),
    );
  });

  app.post('/device', async (c) => {
    const crossOrigin = crossOriginRejection(c, base);
    if (crossOrigin) return crossOrigin;
    const actor = c.get('actor');
    if (!actor.userId || !actor.user || actor.via !== 'web') throw authenticationRequired();
    const params = await readParams(c);
    const decision = params.decision === 'deny' ? 'deny' : 'approve';
    try {
      await deps.oauth.decideDevice({
        userCode: params.user_code ?? '',
        user: actor.user,
        decision,
      });
      return c.html(
        consentPage({
          title: decision === 'approve' ? 'Device approved' : 'Device denied',
          description:
            decision === 'approve'
              ? 'You can return to your terminal; the device will receive tokens on its next poll.'
              : 'The device was not signed in. No tokens were issued.',
          action: '/device',
          hidden: {},
          decisions: [],
        }),
        decision === 'approve' ? 200 : 200,
      );
    } catch (error) {
      if (error instanceof OAuthError) {
        return c.html(
          consentPage({
            title: 'Could not approve that code',
            description: escapeHtml(error.message),
            action: '/device',
            hidden: {},
            decisions: DEVICE_DECISIONS,
            extraFields: '<label for="user_code">Code</label><input id="user_code" name="user_code" type="text" required>',
          }),
          error.status as 400,
        );
      }
      throw error;
    }
  });

  return app;
}
