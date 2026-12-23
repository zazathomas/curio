/**
 * Milestone 14: OAuth 2.1 discovery, PKCE, device flow, refresh reuse revocation,
 * artifact-scoped sub-tokens, and MCP elicitation (AI-1, AI-3, AI-9).
 */

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** New-session alerts spooled in the local mail sink (SMTP is off in tests), in send order. */
async function sessionAlerts(h: Harness): Promise<string[]> {
  const spooled = await h.curio.deps.email.listLocalMessages();
  return spooled.filter((message) => message.kind === 'new_session').map((message) => message.to);
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient(h: Harness, redirectUri: string | string[] = 'http://127.0.0.1:43210/callback'): Promise<string> {
  const response = await jsonRequest(h.app, '/oauth/register', {
    method: 'POST',
    body: JSON.stringify({ client_name: 'Vitest CLI', redirect_uris: Array.isArray(redirectUri) ? redirectUri : [redirectUri] }),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String((response.body as { client_id: string }).client_id);
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
  artifact_scope?: string[];
}

async function authorizeCode(
  h: Harness,
  session: Session,
  input: { clientId: string; challenge: string; redirectUri?: string; scope?: string; artifactScope?: string },
): Promise<string> {
  const redirectUri = input.redirectUri ?? 'http://127.0.0.1:43210/callback';
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: input.clientId,
    redirect_uri: redirectUri,
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
    scope: input.scope ?? 'curio:read curio:write',
    state: 'xyz',
    ...(input.artifactScope ? { artifact_scope: input.artifactScope } : {}),
  });
  const consent = await jsonRequest(h.app, `/oauth/authorize?${query.toString()}`, {
    headers: { cookie: `curio_session=${session.cookie}` },
  });
  expect(consent.status).toBe(200);
  expect(consent.text).toContain('Authorize Vitest CLI');

  const approved = await jsonRequest(h.app, '/oauth/authorize', {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({
      response_type: 'code',
      client_id: input.clientId,
      redirect_uri: redirectUri,
      code_challenge: input.challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: input.scope ?? 'curio:read curio:write',
      artifact_scope: input.artifactScope ?? '',
      decision: 'approve',
    }),
  });
  expect(approved.status).toBe(303);
  const location = approved.headers.get('location') ?? '';
  const code = new URL(location).searchParams.get('code');
  expect(code).toBeTruthy();
  expect(new URL(location).searchParams.get('state')).toBe('xyz');
  return code as string;
}

async function exchangeCode(
  h: Harness,
  input: { clientId: string; code: string; verifier: string; redirectUri?: string },
): Promise<TokenResponse> {
  const response = await jsonRequest(h.app, '/oauth/token', {
    method: 'POST',
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: input.clientId,
      code: input.code,
      redirect_uri: input.redirectUri ?? 'http://127.0.0.1:43210/callback',
      code_verifier: input.verifier,
    }),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as TokenResponse;
}

describe('OAuth discovery and registration (RFC 9728 / RFC 8414)', () => {
  it('publishes protected-resource and authorization-server metadata', async () => {
    harness = await createHarness();
    const resource = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource');
    expect(resource.status).toBe(200);
    expect(resource.body).toMatchObject({
      resource: harness.config.baseUrl,
      authorization_servers: [harness.config.baseUrl],
      bearer_methods_supported: ['header'],
    });

    const metadata = await jsonRequest(harness.app, '/.well-known/oauth-authorization-server');
    expect(metadata.status).toBe(200);
    expect(metadata.body).toMatchObject({
      issuer: harness.config.baseUrl,
      authorization_endpoint: `${harness.config.baseUrl}/oauth/authorize`,
      token_endpoint: `${harness.config.baseUrl}/oauth/token`,
      device_authorization_endpoint: `${harness.config.baseUrl}/oauth/device`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
    const grants = (metadata.body as { grant_types_supported: string[] }).grant_types_supported;
    expect(grants).toContain('authorization_code');
    expect(grants).toContain('refresh_token');
    expect(grants).toContain('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('serves the /mcp path form with only the resource changed', async () => {
    harness = await createHarness();
    const root = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource');
    const mcp = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource/mcp');
    expect(root.status).toBe(200);
    expect(mcp.status).toBe(200);
    expect(mcp.body).toEqual({
      ...(root.body as Record<string, unknown>),
      resource: `${harness.config.baseUrl}/mcp`,
    });
    expect(root.body).toMatchObject({ resource: harness.config.baseUrl });
  });

  it('builds discovery URLs from a base URL with a path prefix', async () => {
    const baseUrl = 'http://localhost:3000/curio';
    harness = await createHarness({ env: { BASE_URL: baseUrl } });
    expect(harness.config.baseUrl).toBe(baseUrl);
    const root = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource');
    expect(root.body).toMatchObject({ resource: baseUrl, authorization_servers: [baseUrl] });
    const mcp = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource/mcp');
    expect(mcp.body).toMatchObject({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      resource_documentation: `${baseUrl}/.well-known/security.txt`,
    });
  });

  it('answers unknown well-known paths as JSON 404, never the SPA shell', async () => {
    harness = await createHarness();
    for (const path of ['/.well-known/unknown', '/.well-known/oauth-protected-resource/nope']) {
      const res = await jsonRequest(harness.app, path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).toContain('application/json');
      expect(res.body, path).toEqual({ error: 'not_found' });
      expect(res.text, path).not.toContain('<div id="root">');
    }
    // Existing well-known routes still resolve before the catch-all.
    expect((await jsonRequest(harness.app, '/.well-known/oauth-protected-resource')).status).toBe(200);
    expect((await jsonRequest(harness.app, '/.well-known/oauth-authorization-server')).status).toBe(200);
    expect((await jsonRequest(harness.app, '/.well-known/security.txt')).status).toBe(200);
  });

  it('keeps OAuth discovery and /mcp unavailable on RENDER_ORIGIN', async () => {
    const renderOrigin = 'http://render.localhost:3000';
    harness = await createHarness({ env: { RENDER_ORIGIN: renderOrigin } });
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/mcp',
    ]) {
      const res = await harness.app.fetch(
        new Request(`${renderOrigin}${path}`, { headers: { host: 'render.localhost' } }),
      );
      const text = await res.text();
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toContain('text/html');
      expect(text, path).not.toContain('<div id="root">');
    }
    const appOrigin = await jsonRequest(harness.app, '/.well-known/oauth-protected-resource/mcp');
    expect(appOrigin.status).toBe(200);
  });

  it('registers public clients and rejects non-loopback http redirect URIs', async () => {
    harness = await createHarness();
    const clientId = await registerClient(harness);
    expect(clientId).toBeTruthy();
    const insecure = await jsonRequest(harness.app, '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://example.com/callback'] }),
    });
    expect(insecure.status).toBe(400);
    expect(insecure.body).toMatchObject({ error: 'invalid_redirect_uri' });
  });
});

describe('third-party host OAuth callbacks (checked against vendor docs)', () => {
  async function verifyCallbacks(email: string, redirectUris: string[]): Promise<{ h: Harness; session: Session; clientId: string }> {
    const h = await createHarness();
    harness = h;
    const session = await signIn(h, email);
    const clientId = await registerClient(h, redirectUris);
    for (const redirectUri of redirectUris) {
      const { verifier, challenge } = pkce();
      const code = await authorizeCode(h, session, { clientId, challenge, redirectUri });
      const tokens = await exchangeCode(h, { clientId, code, verifier, redirectUri });
      expect(tokens.access_token).toMatch(/^curio_/);
    }
    return { h, session, clientId };
  }

  it('accepts Cursor’s loopback and hosted callbacks', async () => {
    await verifyCallbacks('host-cursor@example.com', [
      'http://localhost:8787/callback',
      'https://www.cursor.com/agents/mcp/oauth/callback',
    ]);
  });

  it('accepts VS Code (Copilot) loopback and vscode.dev callbacks', async () => {
    const port = randomInt(20000, 60000);
    await verifyCallbacks('host-vscode@example.com', [
      `http://127.0.0.1:${port}/`,
      'https://vscode.dev/redirect',
    ]);
  });

  it('accepts Gemini CLI’s random localhost callback and still rejects a different port', async () => {
    const port = randomInt(20000, 60000);
    const redirectUri = `http://localhost:${port}/oauth/callback`;
    const { h, session, clientId } = await verifyCallbacks('host-gemini@example.com', [redirectUri]);
    const { challenge } = pkce();
    const otherPort = port === 59999 ? 20000 : port + 1;
    const rejected = await jsonRequest(h.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: `http://localhost:${otherPort}/oauth/callback`,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        scope: 'curio:read',
        decision: 'deny',
      }),
    });
    expect(rejected.status).toBe(400);
  });
});

describe('authorization code + PKCE (AI-1, AI-3)', () => {
  it('issues 15-minute access tokens and rotates refresh tokens', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# OAuth\n' });
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });
    const tokens = await exchangeCode(harness, { clientId, code, verifier });
    expect(tokens.expires_in).toBe(900);
    expect(tokens.token_type).toBe('Bearer');
    expect(/^curio_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(tokens.access_token)).toBe(true);
    expect(tokens.scope).toContain('curio:read');

    // The access token behaves like any other agent credential.
    const me = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ authenticated: true });
    const read = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(read.status).toBe(200);

    // Rotate: the old refresh token is now single-use and a new pair is issued.
    const rotated = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: tokens.refresh_token,
      }),
    });
    expect(rotated.status).toBe(200);
    const second = rotated.body as TokenResponse;
    expect(second.refresh_token).not.toBe(tokens.refresh_token);
    expect(second.expires_in).toBe(900);
    expect(/^curio_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(second.access_token)).toBe(true);
    const refreshedMe = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${second.access_token}` },
    });
    expect(refreshedMe.status).toBe(200);
    expect(refreshedMe.body).toMatchObject({ authenticated: true });
  });

  it('revokes the entire family and blocks the newest refresh token on replay', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-reuse@example.com');
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });
    const first = await exchangeCode(harness, { clientId, code, verifier });

    const rotated = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token }),
    });
    const second = rotated.body as TokenResponse;

    // Replaying the rotated token is treated as theft.
    const replay = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token }),
    });
    expect(replay.status).toBe(400);
    expect(replay.body).toMatchObject({ error: 'invalid_grant' });
    expect(String((replay.body as { error_description: string }).error_description)).toContain('family was revoked');

    // The newest refresh token is dead too, and the old access token is revoked.
    const newest = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: second.refresh_token }),
    });
    expect(newest.status).toBe(400);
    expect(newest.body).toMatchObject({ error: 'invalid_grant' });
    const staleAccess = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${second.access_token}` },
    });
    expect(staleAccess.body).toMatchObject({ authenticated: false });

    const audits = await harness.repo.listAudit({ action: 'oauth.refresh_reuse' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ severity: 'high', client_id: clientId });
  });

  it('rejects PKCE mismatches, code reuse, and unsupported grants', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-pkce@example.com');
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });

    const bad = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: pkce().verifier,
      }),
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: 'invalid_grant' });

    const good = await exchangeCode(harness, { clientId, code, verifier });
    expect(good.access_token).toMatch(/^curio_/);
    const reused = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }),
    });
    expect(reused.status).toBe(400);

    const unsupported = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'password', client_id: clientId }),
    });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body).toMatchObject({ error: 'unsupported_grant_type' });
  });
});

describe('consent POST hardening (audit O-10, O-11)', () => {
  const consentBody = (clientId: string, challenge: string, extra: Record<string, string> = {}) =>
    JSON.stringify({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'http://127.0.0.1:43210/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'curio:read',
      ...extra,
    });

  it('requires a browser-shaped request: Origin or Sec-Fetch-Site must be present and same-origin', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-origin@example.com');
    const clientId = await registerClient(harness);
    const { challenge } = pkce();
    const post = (headers: Record<string, string>, body = consentBody(clientId, challenge)) =>
      jsonRequest(harness!.app, '/oauth/authorize', {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, ...headers },
        body,
      });

    // No Origin and no Sec-Fetch-Site: not a browser form submission; refused.
    expect((await post({})).status).toBe(403);
    // Cross-site fetch metadata is refused even when Origin matches.
    expect((await post({ origin: harness.config.baseUrl, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    // Same-origin fetch metadata without Origin is accepted (older proxies strip Origin).
    const noOrigin = await post({ 'sec-fetch-site': 'same-origin' });
    expect(noOrigin.status).toBe(303);
    expect(noOrigin.headers.get('location')).toContain('code=');
    // The normal browser case.
    const normal = await post({ origin: harness.config.baseUrl, 'sec-fetch-site': 'same-origin' });
    expect(normal.status).toBe(303);
    // Device consent shares the guard.
    const device = await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ user_code: 'ABCD-EFGH', decision: 'approve' }),
    });
    expect(device.status).toBe(403);
  });

  it('re-checks response_type on the consent POST', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-rt@example.com');
    const clientId = await registerClient(harness);
    const { challenge } = pkce();
    const res = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: consentBody(clientId, challenge, { response_type: 'token' }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(res.text).toContain('response_type must be &quot;code&quot;');
  });

  it('verifies PKCE with a constant-time compare and still rejects wrong or malformed verifiers', async () => {
    const { verifyPkce } = await import('../src/services/oauth.js');
    const { verifier, challenge } = pkce();
    // Replace the final character with one that is deterministically different.
    const corruptTail = (value: string): string =>
      `${value.slice(0, -1)}${value.endsWith('x') ? 'y' : 'x'}`;
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce(corruptTail(verifier), challenge)).toBe(false);
    expect(verifyPkce(verifier, corruptTail(challenge))).toBe(false);
    expect(verifyPkce(verifier, challenge.slice(0, 10))).toBe(false);
    expect(verifyPkce('short', challenge)).toBe(false);
  });
});

describe('consent POST never redirects to an unvalidated redirect_uri (RFC 6749 §4.1.2.1)', () => {
  it('returns 400 instead of a redirect when deny arrives with an unregistered redirect_uri', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-open-redirect@example.com');
    const clientId = await registerClient(harness);
    const { challenge } = pkce();

    const denied = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://attacker.example/steal',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        scope: 'curio:read',
        decision: 'deny',
      }),
    });
    expect(denied.status).toBe(400);
    expect(denied.headers.get('location')).toBeNull();
    expect(denied.text).toContain('Invalid authorization request');
  });

  it('returns 400 instead of a redirect for an unknown client_id', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-unknown-client@example.com');
    const { challenge } = pkce();

    for (const decision of ['approve', 'deny']) {
      const res = await jsonRequest(harness.app, '/oauth/authorize', {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify({
          response_type: 'code',
          client_id: 'not-a-registered-client',
          redirect_uri: 'https://attacker.example/steal',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          decision,
        }),
      });
      expect(res.status, decision).toBe(400);
      expect(res.headers.get('location'), decision).toBeNull();
    }
  });

  it('still redirects with access_denied once the redirect_uri is registered', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-deny@example.com');
    const clientId = await registerClient(harness);
    const { challenge } = pkce();

    const denied = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        scope: 'curio:read',
        decision: 'deny',
      }),
    });
    expect(denied.status).toBe(303);
    const location = new URL(denied.headers.get('location') ?? '');
    expect(location.origin).toBe('http://127.0.0.1:43210');
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('xyz');
  });

  it('rejects cross-origin consent submissions on /oauth/authorize and /device', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-cross-origin@example.com');
    const clientId = await registerClient(harness);
    const { challenge } = pkce();

    const authorize = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: 'https://attacker.example' },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'curio:read',
        decision: 'approve',
      }),
    });
    expect(authorize.status).toBe(403);
    expect(authorize.body).toMatchObject({ error: 'invalid_origin' });
    expect(authorize.headers.get('location')).toBeNull();

    const device = await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: 'https://attacker.example' },
      body: JSON.stringify({ user_code: 'ABCD-EFGH', decision: 'approve' }),
    });
    expect(device.status).toBe(403);
    expect(device.body).toMatchObject({ error: 'invalid_origin' });

    // The route's own guard, not only the app-wide cookie-CSRF middleware: an anonymous
    // cross-origin consent POST is refused before the sign-in challenge is raised.
    const anonymous = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://attacker.example' },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'curio:read',
        decision: 'approve',
      }),
    });
    expect(anonymous.status).toBe(403);
    expect(anonymous.body).toMatchObject({ error: 'invalid_origin' });

    const anonymousDevice = await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { origin: 'https://attacker.example' },
      body: JSON.stringify({ user_code: 'ABCD-EFGH', decision: 'approve' }),
    });
    expect(anonymousDevice.status).toBe(403);
    expect(anonymousDevice.body).toMatchObject({ error: 'invalid_origin' });

    // Same-origin consent POSTs still work.
    const { challenge: fresh } = pkce();
    const approved = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: fresh,
        code_challenge_method: 'S256',
        state: 'xyz',
        scope: 'curio:read',
        decision: 'approve',
      }),
    });
    expect(approved.status).toBe(303);
    expect(new URL(approved.headers.get('location') ?? '').searchParams.get('code')).toBeTruthy();
  });
});

describe('device authorization grant (RFC 8628)', () => {
  it('polls until the user approves, then issues tokens', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-device@example.com');
    const clientId = await registerClient(harness);

    const start = await jsonRequest(harness.app, '/oauth/device/code', {
      method: 'POST',
      body: JSON.stringify({ client_id: clientId, scope: 'curio:read curio:write' }),
    });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const device = start.body as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
      interval: number;
      expires_in: number;
    };
    expect(device.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(device.verification_uri).toBe(`${harness.config.baseUrl}/device`);
    expect(device.verification_uri_complete).toContain(device.user_code);

    const pending = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });
    expect(pending.status).toBe(400);
    expect(pending.body).toMatchObject({ error: 'authorization_pending' });

    const page = await jsonRequest(harness.app, `/device?user_code=${device.user_code}`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(page.status).toBe(200);
    expect(page.text).toContain('Connect a device');

    const approved = await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ user_code: device.user_code, decision: 'approve' }),
    });
    expect(approved.status).toBe(200);
    expect(approved.text).toContain('Device approved');

    const tokens = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });
    expect(tokens.status).toBe(200);
    expect((tokens.body as TokenResponse).expires_in).toBe(900);

    const consumed = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });
    expect(consumed.status).toBe(400);
  });

  it('reports access_denied when the user denies the device', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-device-deny@example.com');
    const clientId = await registerClient(harness);
    const start = await jsonRequest(harness.app, '/oauth/device/code', {
      method: 'POST',
      body: JSON.stringify({ client_id: clientId }),
    });
    const device = start.body as { device_code: string; user_code: string };
    await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ user_code: device.user_code, decision: 'deny' }),
    });
    const denied = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });
    expect(denied.status).toBe(400);
    expect(denied.body).toMatchObject({ error: 'access_denied' });
  });
});

describe('artifact-scoped sub-tokens (AI-3)', () => {
  it('mints artifact-scoped static tokens through the token API', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scoped-static@example.com');
    const allowed = await createArtifact(harness, owner, { title: 'Allowed', content: '# A\n' });
    const other = await createArtifact(harness, owner, { title: 'Other', content: '# B\n' });
    const created = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        name: 'narrow',
        scopes: ['curio:read', 'curio:write'],
        artifact_scope: [allowed.slug],
      }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const token = (created.body as { token: string }).token;
    expect(
      (created.body as { token_record: { artifact_scope: string[] } }).token_record.artifact_scope,
    ).toEqual([allowed.slug]);

    expect(
      (await jsonRequest(harness.app, `/api/v1/artifacts/${allowed.slug}`, {
        headers: { authorization: `Bearer ${token}` },
      })).status,
    ).toBe(200);
    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${other.slug}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'artifact_scope_violation' });
  });

  it('restricts REST and MCP access to the allowlisted artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scoped-owner@example.com');
    const allowed = await createArtifact(harness, owner, { title: 'Allowed', content: '# Allowed\n' });
    const other = await createArtifact(harness, owner, { title: 'Other', content: '# Other\n' });
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, {
      clientId,
      challenge,
      scope: 'curio:read curio:write',
      artifactScope: allowed.slug,
    });
    const tokens = await exchangeCode(harness, { clientId, code, verifier });
    expect(tokens.artifact_scope).toEqual([allowed.slug]);

    const ok = await jsonRequest(harness.app, `/api/v1/artifacts/${allowed.slug}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(ok.status).toBe(200);
    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${other.slug}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'artifact_scope_violation', allowed: [allowed.slug] });

    const list = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine', {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect((list.body as { artifacts: { slug: string }[] }).artifacts.map((item) => item.slug)).toEqual([
      allowed.slug,
    ]);

    const create = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ title: 'New', type: 'text/markdown', content: '# New\n' }),
    });
    expect(create.status).toBe(403);

    const mcpDenied = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
      }),
    });
    const sessionId = mcpDenied.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    const call = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId ?? '',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'curio_get', arguments: { artifact: other.slug } },
      }),
    });
    const result = (call.body as { result: { isError?: boolean; structuredContent: { error: string } } }).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toBe('artifact_scope_violation');
  });
});

describe('MCP sessions survive OAuth access-token rotation', () => {
  const mcpHeaders = (token: string, sessionId?: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  });

  async function mcpInit(h: Harness, token: string): Promise<string> {
    const init = await jsonRequest(h.app, '/mcp', {
      method: 'POST',
      headers: mcpHeaders(token),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
      }),
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    return sessionId as string;
  }

  function mcpList(h: Harness, token: string, sessionId: string, id = 2) {
    return jsonRequest(h.app, '/mcp', {
      method: 'POST',
      headers: mcpHeaders(token, sessionId),
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
    });
  }

  async function refresh(h: Harness, clientId: string, refreshToken: string): Promise<TokenResponse> {
    const rotated = await jsonRequest(h.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }),
    });
    expect(rotated.status).toBe(200);
    return rotated.body as TokenResponse;
  }

  it('keeps the session when the same client presents a rotated access token', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'rotate-owner@example.com');
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });
    const first = await exchangeCode(harness, { clientId, code, verifier });

    const sessionId = await mcpInit(harness, first.access_token);
    const before = await mcpList(harness, first.access_token, sessionId);
    expect(before.status).toBe(200);

    // Every refresh mints a new api_tokens row (new tokenId). The MCP client keeps its
    // Mcp-Session-Id and simply sends the new bearer; the session must carry on.
    const second = await refresh(harness, clientId, first.refresh_token);
    expect(second.access_token).not.toBe(first.access_token);
    const after = await mcpList(harness, second.access_token, sessionId, 3);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect((after.body as { result?: { tools?: unknown[] } }).result?.tools?.length).toBeGreaterThan(0);

    // And again, to prove it is not a one-shot grace.
    const third = await refresh(harness, clientId, second.refresh_token);
    const again = await mcpList(harness, third.access_token, sessionId, 4);
    expect(again.status).toBe(200);
  });

  it('returns 404 (re-initialize) when an unrelated credential presents the session id', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'rotate-owner-2@example.com');
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });
    const oauthTokens = await exchangeCode(harness, { clientId, code, verifier });
    const sessionId = await mcpInit(harness, oauthTokens.access_token);

    // Same user, but a static token: a different credential, so the session is not shared.
    const staticToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const foreign = await mcpList(harness, staticToken, sessionId);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({ error: { code: -32001 } });

    // A second OAuth client for the same user is also a different credential.
    const otherClientId = await registerClient(harness, 'http://127.0.0.1:43211/callback');
    const other = pkce();
    const otherCode = await authorizeCode(harness, owner, {
      clientId: otherClientId,
      challenge: other.challenge,
      redirectUri: 'http://127.0.0.1:43211/callback',
    });
    const otherTokens = await exchangeCode(harness, {
      clientId: otherClientId,
      code: otherCode,
      verifier: other.verifier,
      redirectUri: 'http://127.0.0.1:43211/callback',
    });
    const otherClient = await mcpList(harness, otherTokens.access_token, sessionId);
    expect(otherClient.status).toBe(404);

    // The original credential is unaffected.
    const stillOk = await mcpList(harness, oauthTokens.access_token, sessionId, 5);
    expect(stillOk.status).toBe(200);
  });

  it('does not share a session across static tokens of the same user', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'static-owner@example.com');
    const a = await mintToken(harness, owner.userId, ['curio:read'], 'a');
    const b = await mintToken(harness, owner.userId, ['curio:read'], 'b');
    const sessionId = await mcpInit(harness, a);
    expect((await mcpList(harness, b, sessionId)).status).toBe(404);
    expect((await mcpList(harness, a, sessionId, 3)).status).toBe(200);
  });
});

describe('new-session security alert for CLI/OAuth logins (AUTH-3)', () => {
  it('alerts once per new token family and never on refresh rotation', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-alert@example.com');
    const clientId = await registerClient(harness);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(harness, owner, { clientId, challenge });

    const tokens = await exchangeCode(harness, { clientId, code, verifier });
    expect(await sessionAlerts(harness)).toEqual(['oauth-alert@example.com']);

    // Refresh rotation reuses the family: no second alert.
    const rotated = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token }),
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(await sessionAlerts(harness)).toHaveLength(1);

    // The alert is audited as a session-scoped event, not tied to artifact content.
    const audit = await harness.repo.listAudit({ action: 'oauth.token_issued' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.details)).not.toContain(tokens.access_token);
  });

  it('alerts on device-code login too', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'oauth-device-alert@example.com');
    const clientId = await registerClient(harness);
    const start = await jsonRequest(harness.app, '/oauth/device/code', {
      method: 'POST',
      body: JSON.stringify({ client_id: clientId, scope: 'curio:read' }),
    });
    const device = start.body as { device_code: string; user_code: string };
    await jsonRequest(harness.app, '/device', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ user_code: device.user_code, decision: 'approve' }),
    });
    const tokens = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });
    expect(tokens.status, JSON.stringify(tokens.body)).toBe(200);
    expect(await sessionAlerts(harness)).toEqual(['oauth-device-alert@example.com']);
  });
});

describe('RFC 9207 issuer in authorization responses', () => {
  it('advertises iss support and includes iss on every success, deny and error redirect', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'oauth-iss@example.com');
    const clientId = await registerClient(h);
    const { challenge } = pkce();

    const metadata = await jsonRequest(h.app, '/.well-known/oauth-authorization-server');
    expect(metadata.body).toMatchObject({ authorization_response_iss_parameter_supported: true });

    const post = (decision: string, extra: Record<string, string> = {}) =>
      jsonRequest(h.app, '/oauth/authorize', {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
        body: JSON.stringify({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'http://127.0.0.1:43210/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'iss-state',
          scope: 'curio:read',
          decision,
          ...extra,
        }),
      });

    const consent = await jsonRequest(
      harness.app,
      `/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'iss-state',
        scope: 'curio:read',
      }).toString()}`,
      { headers: { cookie: `curio_session=${owner.cookie}` } },
    );
    expect(consent.status).toBe(200);

    const approved = await post('approve');
    expect(approved.status).toBe(303);
    const approvedLocation = new URL(approved.headers.get('location') ?? '');
    expect(approvedLocation.searchParams.get('iss')).toBe(harness.config.baseUrl);
    expect(approvedLocation.searchParams.get('code')).toBeTruthy();
    expect(approvedLocation.searchParams.get('state')).toBe('iss-state');

    const denied = await post('deny');
    expect(denied.status).toBe(303);
    const deniedLocation = new URL(denied.headers.get('location') ?? '');
    expect(deniedLocation.searchParams.get('error')).toBe('access_denied');
    expect(deniedLocation.searchParams.get('iss')).toBe(harness.config.baseUrl);

    // An error raised while issuing the code still redirects with iss (never to a bad target).
    const errored = await post('approve', { scope: 'curio:not-a-scope' });
    expect(errored.status).toBe(303);
    const errorLocation = new URL(errored.headers.get('location') ?? '');
    expect(errorLocation.searchParams.get('error')).toBe('invalid_scope');
    expect(errorLocation.searchParams.get('iss')).toBe(harness.config.baseUrl);
  });
});
