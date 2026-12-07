/**
 * Phase 3 Milestone 16 — external identity & gateway auth plugins (AUTH-6).
 *
 * Covers: tailscale LocalAPI `WhoIs` (mock Unix socket), `tailscale serve` loopback guard,
 * gateway JWT (JWKS/HMAC) verification, tag-verified gateway peers, dual MCP auth, zero-SMTP
 * grant auto-activation, and the passwordless HL-2 anti-self-approval guard.
 */

import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createHarness, jsonRequest, testEnv, type Harness } from './helpers.js';
import { GatewayAssertionPlugin, claimScopes } from '../src/auth/plugins/gateway.js';
import { TailscaleIdentityPlugin, localApiWhoIs } from '../src/auth/plugins/tailscale.js';
import { loadIdentityPlugin } from '../src/auth/plugins/loader.js';
import { createLogger } from '../src/logger.js';
import { isLoopbackAddress, ipInCidr, isTrustedPeer } from '../src/auth/plugins/peer.js';
/**
 * Sign in without the local-mode route: plugin deployments have no cookie login, so tests
 * mint a real session row through the auth service.
 */
async function sessionFor(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id };
}

const HMAC_SECRET = 'gateway-hmac-secret-that-is-long-enough-32';
const ISSUER = 'https://aperture.example.com';
const AUDIENCE = 'curio';

let harness: Harness | undefined;
let sockets: Server[] = [];
let dirs: string[] = [];

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const server of sockets) await new Promise<void>((resolve) => server.close(() => resolve()));
  sockets = [];
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** Mock `tailscaled` LocalAPI over a Unix domain socket. */
async function mockTailscaled(
  respond: (addr: string) => { status: number; body: unknown },
): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'curio-tailscaled-'));
  dirs.push(dir);
  const socketPath = path.join(dir, 'tailscaled.sock');
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local-tailscaled.sock');
    const addr = url.searchParams.get('addr') ?? '';
    const result = respond(addr);
    const body = JSON.stringify(result.body);
    res.writeHead(result.status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  sockets.push(server);
  return socketPath;
}

function tailscaleWhoIs(login: string, id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    UserProfile: { ID: id, LoginName: login, DisplayName: login.split('@')[0] },
    Node: { ID: `n-${id}`, Name: 'node', Tags: [] },
    ...extra,
  };
}

async function gatewayToken(claims: Record<string, unknown>, options: { secret?: string; expiresIn?: string } = {}): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(new TextEncoder().encode(options.secret ?? HMAC_SECRET));
}

function pluginHarnessEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    AUTH_MODE: 'plugin',
    AUTH_PLUGIN: 'gateway-assertion',
    GATEWAY_JWT_SECRET: HMAC_SECRET,
    GATEWAY_JWT_ISSUER: ISSUER,
    GATEWAY_JWT_AUDIENCE: AUDIENCE,
    SESSION_SECRET: 'test-session-secret-test-session-secret-32',
    ...overrides,
  };
}

describe('peer helpers (AUTH-6 zero header trust)', () => {
  it('classifies loopback peers, CIDR membership and IPv4-mapped addresses', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.9.9.9')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('100.64.0.9')).toBe(false);
    expect(isLoopbackAddress(null)).toBe(false);

    expect(ipInCidr('10.1.2.3', '10.0.0.0/8')).toBe(true);
    expect(ipInCidr('11.1.2.3', '10.0.0.0/8')).toBe(false);
    expect(ipInCidr('192.168.1.5', '192.168.1.5/32')).toBe(true);
    expect(ipInCidr('fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::/48')).toBe(true);
    expect(isTrustedPeer('10.1.2.3', ['192.168.0.0/16', '10.0.0.0/8'])).toBe(true);
    expect(isTrustedPeer(null, ['10.0.0.0/8'])).toBe(false);
    expect(isTrustedPeer('10.1.2.3', [])).toBe(false);
  });
});

describe('tailscale plugin (AUTH-6)', () => {
  it('resolves identity through LocalAPI WhoIs over a Unix socket', async () => {
    const socketPath = await mockTailscaled((addr) =>
      addr === '100.100.1.2:5555'
        ? { status: 200, body: tailscaleWhoIs('ada@example.com', 42) }
        : { status: 403, body: { message: 'not found' } },
    );
    const response = await localApiWhoIs(socketPath, '100.100.1.2:5555');
    expect(response?.UserProfile?.LoginName).toBe('ada@example.com');

    const plugin = new TailscaleIdentityPlugin({ socketPath, capKey: 'curio.dev/cap/auth', serveHeaders: false });
    const identity = await plugin.authenticate(new Request('http://curio.test/api/v1/me'), {
      address: '100.100.1.2',
      port: 5555,
    });
    expect(identity).toEqual({
      provider: 'tailscale',
      externalId: '42',
      email: 'ada@example.com',
      displayName: 'ada',
      clientName: 'tailscale',
    });

    // Unmapped peer → no identity (fail closed).
    const denied = await plugin.authenticate(new Request('http://curio.test/'), { address: '100.100.1.3', port: 1234 });
    expect(denied).toBeNull();
  });

  it('maps CapMap operator, MCP scopes and groups for the configured capability key', async () => {
    const socketPath = await mockTailscaled(() => ({
      status: 200,
      body: tailscaleWhoIs('grace@example.com', 7, {
        CapMap: {
          'curio.dev/cap/auth': [{ is_operator: true, mcp_scopes: ['curio:read'], groups: ['eng'] }],
        },
      }),
    }));
    const plugin = new TailscaleIdentityPlugin({ socketPath, capKey: 'curio.dev/cap/auth', serveHeaders: false });
    const identity = await plugin.authenticate(new Request('http://curio.test/'), { address: '100.100.1.2', port: 9 });
    expect(identity?.isOperator).toBe(true);
    expect(identity?.mcpScopes).toEqual(['curio:read']);
    expect(identity?.groups).toEqual(['eng']);
  });

  it('refuses to start with TAILSCALE_SERVE_HEADERS on a non-loopback bind', () => {
    expect(() =>
      loadConfig(
        testEnv({
          AUTH_MODE: 'plugin',
          AUTH_PLUGIN: 'tailscale',
          TAILSCALE_SERVE_HEADERS: 'true',
          HOST: '0.0.0.0',
        }),
      ),
    ).toThrow(/TAILSCALE_SERVE_HEADERS/);

    const config = loadConfig(
      testEnv({ AUTH_MODE: 'plugin', AUTH_PLUGIN: 'tailscale', TAILSCALE_SERVE_HEADERS: 'true', HOST: '127.0.0.1' }),
    );
    expect(config.authPlugin).toBe('tailscale');
  });

  it('accepts serve headers only from a loopback peer', async () => {
    const plugin = new TailscaleIdentityPlugin({
      socketPath: '/nonexistent.sock',
      capKey: 'curio.dev/cap/auth',
      serveHeaders: true,
      onWarn: () => undefined,
    });
    const headers = { 'tailscale-user-login': 'Ada@Example.com', 'tailscale-user-name': 'Ada' };
    const loopback = await plugin.authenticate(
      new Request('http://curio.test/', { headers }),
      { address: '127.0.0.1', port: 5000 },
    );
    expect(loopback?.email).toBe('ada@example.com');

    const spoofed = await plugin.authenticate(
      new Request('http://curio.test/', { headers }),
      { address: '100.64.0.9', port: 5000 },
    );
    expect(spoofed).toBeNull();
  });
});

describe('gateway-assertion plugin (AUTH-6)', () => {
  it('verifies HMAC assertions and rejects expired, wrong-audience and bad-signature tokens', async () => {
    const plugin = new GatewayAssertionPlugin({
      jwtHeader: 'x-curio-assertion',
      jwtSecret: HMAC_SECRET,
      issuer: ISSUER,
      audience: AUDIENCE,
      emailHeader: 'x-forwarded-email',
      nameHeader: 'x-forwarded-user',
      trustedProxyCidrs: [],
      trustedGatewayTags: [],
      onWarn: () => undefined,
    });

    const good = await gatewayToken({ sub: 'u-1', email: 'Ada@Example.com', name: 'Ada', scp: 'curio:read curio:write' });
    const identity = await plugin.authenticate(
      new Request('http://curio.test/mcp', { headers: { 'x-curio-assertion': good } }),
      { address: null, port: null },
    );
    expect(identity?.email).toBe('ada@example.com');
    expect(identity?.mcpScopes).toEqual(['curio:read', 'curio:write']);

    const expired = await gatewayToken({ sub: 'u-1', email: 'ada@example.com' }, { expiresIn: '-2m' });
    expect(
      await plugin.authenticate(new Request('http://curio.test/', { headers: { 'x-curio-assertion': expired } }), {
        address: null,
        port: null,
      }),
    ).toBeNull();

    const wrongSignature = await gatewayToken({ sub: 'u-1', email: 'ada@example.com' }, { secret: 'another-secret-another-secret-32-bytes' });
    expect(
      await plugin.authenticate(new Request('http://curio.test/', { headers: { 'x-curio-assertion': wrongSignature } }), {
        address: null,
        port: null,
      }),
    ).toBeNull();

    const wrongAudience = await new SignJWT({ sub: 'u-1', email: 'ada@example.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience('someone-else')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(HMAC_SECRET));
    expect(
      await plugin.authenticate(new Request('http://curio.test/', { headers: { 'x-curio-assertion': wrongAudience } }), {
        address: null,
        port: null,
      }),
    ).toBeNull();
  });

  it('accepts forwarded email only when WhoIs confirms an allowed gateway tag', async () => {
    const whois = async (address: string) => ({
      Node: { ID: 'n1', Name: 'aperture', Tags: address === '100.64.0.9' ? ['tag:aperture-gateway'] : ['tag:workstation'] },
    });
    const plugin = new GatewayAssertionPlugin({
      jwtHeader: 'x-curio-assertion',
      emailHeader: 'x-forwarded-email',
      nameHeader: 'x-forwarded-user',
      trustedProxyCidrs: [],
      trustedGatewayTags: ['tag:aperture-gateway'],
      whois,
      onWarn: () => undefined,
    });
    const request = new Request('http://curio.test/mcp', {
      headers: { 'x-forwarded-email': 'Ada@Example.com', 'x-forwarded-user': 'Ada' },
    });
    expect((await plugin.authenticate(request, { address: '100.64.0.9', port: 1 }))?.email).toBe('ada@example.com');
    expect(await plugin.authenticate(request, { address: '100.64.0.10', port: 1 })).toBeNull();
  });

  it('refuses to start without JWT verification or a verifiable peer', () => {
    expect(() => loadConfig(testEnv({ AUTH_MODE: 'plugin', AUTH_PLUGIN: 'gateway-assertion' }))).toThrow(
      /GATEWAY_JWKS_URL or GATEWAY_JWT_SECRET/,
    );
    expect(() =>
      loadConfig(
        testEnv({
          AUTH_MODE: 'plugin',
          AUTH_PLUGIN: 'gateway-assertion',
          TRUSTED_PROXY_CIDRS: '10.0.0.0/8',
        }),
      ),
    ).not.toThrow();
  });

  it('parses OAuth scope claims into Curio scopes', () => {
    expect(claimScopes('curio:read nope curio:export')).toEqual(['curio:read', 'curio:export']);
    expect(claimScopes(['curio:share', 'curio:share'])).toEqual(['curio:share']);
    expect(claimScopes(undefined)).toEqual([]);
  });
});

describe('gateway JWKS verification (AUTH-6)', () => {
  it('verifies RS256 assertions against a remote JWKS and rejects a foreign key', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const { privateKey: otherKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const jwksServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    sockets.push(jwksServer);
    const address = jwksServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    harness = await createHarness({
      env: pluginHarnessEnv({
        GATEWAY_JWT_SECRET: undefined,
        GATEWAY_JWKS_URL: `http://127.0.0.1:${port}/jwks.json`,
      }),
    });
    const sign = (key: typeof privateKey) =>
      new SignJWT({ sub: 'jwks-1', email: 'jwks@example.com', scp: ['curio:read'] })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key);

    const valid = await sign(privateKey);
    const ok = await jsonRequest(harness.app, '/api/v1/me', { headers: { 'x-curio-assertion': valid } });
    const body = ok.body as { authenticated: boolean; user: { email: string }; auth_source: string };
    expect(body.authenticated).toBe(true);
    expect(body.user.email).toBe('jwks@example.com');
    expect(body.auth_source).toBe('plugin');

    const forged = await sign(otherKey);
    const rejected = await jsonRequest(harness.app, '/api/v1/me', { headers: { 'x-curio-assertion': forged } });
    expect((rejected.body as { authenticated: boolean }).authenticated).toBe(false);
  });
});

describe('external ESM plugin loader (AUTH-6)', () => {
  it('loads a local ESM module and authenticates through it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'curio-plugin-'));
    dirs.push(dir);
    const modulePath = path.join(dir, 'plugin.mjs');
    writeFileSync(
      modulePath,
      `export default {
  name: 'smoke-plugin',
  async authenticate(req) {
    const email = req.headers.get('x-smoke-user');
    if (!email) return null;
    return { provider: 'smoke', externalId: 'smoke-' + email, email, displayName: 'Smoke' };
  }
};
`,
      'utf8',
    );
    harness = await createHarness({ env: { AUTH_MODE: 'plugin', AUTH_PLUGIN: modulePath } });
    const ok = await jsonRequest(harness.app, '/api/v1/me', { headers: { 'x-smoke-user': 'esm@example.com' } });
    expect(ok.status).toBe(200);
    const body = ok.body as { authenticated: boolean; user: { email: string }; auth_source: string };
    expect(body.authenticated).toBe(true);
    expect(body.user.email).toBe('esm@example.com');
    expect(body.auth_source).toBe('plugin');
  });

  it('rejects an unknown plugin name and a module without authenticate()', async () => {
    await expect(
      loadIdentityPlugin(loadConfig(testEnv({ AUTH_MODE: 'plugin', AUTH_PLUGIN: 'not-a-plugin' })), createLogger('silent')),
    ).rejects.toThrow(/Unknown AUTH_PLUGIN/);

    const dir = mkdtempSync(path.join(tmpdir(), 'curio-plugin-bad-'));
    dirs.push(dir);
    const modulePath = path.join(dir, 'bad.mjs');
    writeFileSync(modulePath, 'export default { name: "bad" };\n', 'utf8');
    await expect(
      loadIdentityPlugin(loadConfig(testEnv({ AUTH_MODE: 'plugin', AUTH_PLUGIN: modulePath })), createLogger('silent')),
    ).rejects.toThrow(/must implement authenticate/);
  });
});

describe('zero-SMTP delivery through plugin.notify (AUTH-6)', () => {
  it('routes invitation and HL-2 confirmation notices to the plugin when SMTP is off', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'curio-notify-'));
    dirs.push(dir);
    const outbox = path.join(dir, 'outbox.jsonl');
    const modulePath = path.join(dir, 'notify-plugin.mjs');
    writeFileSync(
      modulePath,
      `import { appendFileSync } from 'node:fs';
const OUTBOX = ${JSON.stringify(outbox)};
export default {
  name: 'notify-plugin',
  async authenticate(req) {
    const email = req.headers.get('x-notify-user');
    if (!email) return null;
    return { provider: 'notify', externalId: 'notify-' + email, email, clientName: 'gateway' };
  },
  async notify(event) {
    appendFileSync(OUTBOX, JSON.stringify(event) + String.fromCharCode(10));
  }
};
`,
      'utf8',
    );
    harness = await createHarness({
      env: { AUTH_MODE: 'plugin', AUTH_PLUGIN: modulePath, POLICY_AGENT_SHARE_CONFIRMATION: 'all' },
    });
    const asUser = await jsonRequest(harness.app, '/api/v1/me', { headers: { 'x-notify-user': 'notify-owner@example.com' } });
    expect((asUser.body as { authenticated: boolean }).authenticated).toBe(true);

    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { 'x-notify-user': 'notify-owner@example.com' },
      body: JSON.stringify({ type: 'text/markdown', title: 'Notified doc', content: '# notified' }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slug = (created.body as { slug: string }).slug;

    const shared = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { 'x-notify-user': 'notify-owner@example.com' },
      body: JSON.stringify({ emails: ['invitee@example.com'], role: 'viewer' }),
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    // AUTH-7: plugin mode is SSO-only, so the invite is a link-less notice.
    expect((shared.body as { results: { delivery: string }[] }).results[0]?.delivery).toBe('sso');

    // An agent share on the same artifact creates an HL-2 confirmation → notify too.
    const owner = await harness.repo.findUserByEmail('notify-owner@example.com');
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { 'x-notify-user': 'notify-owner@example.com' },
      body: JSON.stringify({ name: 'agent-share', scopes: ['curio:read', 'curio:share'] }),
    });
    const token = (minted.body as { token: string }).token;
    const agentShare = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['second@example.com'], role: 'viewer' }),
    });
    expect(agentShare.status).toBe(200);
    expect((agentShare.body as { pending?: unknown }).pending).toBeTruthy();

    const events = readFileSync(outbox, 'utf8')
      .trim()
      .split(String.fromCharCode(10))
      .map((line) => JSON.parse(line) as { kind: string; toEmail: string; url: string; code?: string });
    const invite = events.find((event) => event.kind === 'invite');
    expect(invite?.toEmail).toBe('invitee@example.com');
    // The notice points at the artifact; the recipient signs in through the plugin and the
    // pending grant activates then. No sign-in token ever reaches a third-party transport.
    expect(invite?.url).toBe(`${harness.config.baseUrl}/a/${slug}`);
    expect(JSON.stringify(events)).not.toContain('/auth/verify?token=');
    const confirmation = events.find((event) => event.kind === 'confirmation');
    expect(confirmation?.toEmail).toBe(owner?.email);
    expect(confirmation?.code).toBeTruthy();
    expect(confirmation?.url).toContain('/confirm/');
    // No artifact bodies or raw tokens in any notice.
    expect(JSON.stringify(events)).not.toContain('# notified');
    expect(JSON.stringify(events)).not.toContain(token);
  });
});

describe('plugin identity through the app (AUTH-6)', () => {
  it('provisions a user, binds external_identities, activates pending grants and maps operator', async () => {
    const socketPath = await mockTailscaled(() => ({
      status: 200,
      body: tailscaleWhoIs('ada@example.com', 42, {
        CapMap: { 'curio.dev/cap/auth': [{ mcp_scopes: ['curio:read'] }] },
      }),
    }));
    harness = await createHarness({
      env: {
        AUTH_MODE: 'plugin',
        AUTH_PLUGIN: 'tailscale',
        TAILSCALE_SOCKET_PATH: socketPath,
        OPERATOR_EMAILS: 'ada@example.com',
      },
      peer: { address: '100.100.1.2', port: 5555 },
    });

    // An owner invites ada's email before ada ever signs in (zero SMTP).
    const owner = await sessionFor(harness, 'owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ type: 'text/markdown', title: 'Tailnet doc', content: '# hi' }),
    });
    const slug = (created.body as { slug: string }).slug;
    const artifact = await harness.repo.findArtifactBySlug(slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'ada@example.com',
      role: 'editor',
      status: 'pending',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: null,
      expiresAt: null,
    });

    const me = await jsonRequest(harness.app, '/api/v1/me');
    expect(me.status).toBe(200);
    const body = me.body as {
      authenticated: boolean;
      via: string;
      auth_source: string;
      user: { email: string; is_operator: boolean };
    };
    expect(body.authenticated).toBe(true);
    expect(body.via).toBe('web');
    expect(body.auth_source).toBe('plugin');
    expect(body.user.email).toBe('ada@example.com');
    expect(body.user.is_operator).toBe(true);

    const user = await harness.repo.findUserByEmail('ada@example.com');
    const identity = await harness.repo.findExternalIdentity('tailscale', '42');
    expect(identity?.userId).toBe(user?.id);
    expect(identity?.email).toBe('ada@example.com');

    // The pending grant is active, so the artifact is readable without any magic link.
    const read = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`);
    expect(read.status).toBe(200);
    expect((read.body as { role: string }).role).toBe('editor');
  });

  it('keeps RENDER_ORIGIN outside plugin auth and provisions no user there', async () => {
    harness = await createHarness({
      env: pluginHarnessEnv({ RENDER_ORIGIN: 'http://render.localhost:3000' }),
    });
    const token = await gatewayToken({ sub: 'gw-render', email: 'render-user@example.com' });
    const response = await harness.app.fetch(
      new Request('http://localhost:3000/r/some-slug/v1/token/', {
        headers: { host: 'render.localhost:3000', 'x-curio-assertion': token },
      }),
    );
    // The render token, not the gateway assertion, decides access.
    expect([403, 404]).toContain(response.status);
    expect(await harness.repo.findUserByEmail('render-user@example.com')).toBeUndefined();
    expect(await harness.repo.findExternalIdentity('gateway-assertion', 'gw-render')).toBeUndefined();
  });

  it('accepts a valid JWT assertion end-to-end and rejects a tampered one', async () => {
    harness = await createHarness({ env: pluginHarnessEnv() });
    const token = await gatewayToken({ sub: 'gw-1', email: 'gateway@example.com', scp: 'curio:read' });

    const ok = await jsonRequest(harness.app, '/api/v1/me', { headers: { 'x-curio-assertion': token } });
    expect(ok.status).toBe(200);
    expect((ok.body as { authenticated: boolean }).authenticated).toBe(true);

    const bad = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { 'x-curio-assertion': `${token.slice(0, -3)}abc` },
    });
    expect((bad.body as { authenticated: boolean }).authenticated).toBe(false);
  });

  it('forces via="agent" on /mcp with the configured scope ceiling and hides unscoped tools', async () => {
    harness = await createHarness({
      env: pluginHarnessEnv({ GATEWAY_MCP_DEFAULT_SCOPES: 'curio:read' }),
    });
    const token = await gatewayToken({ sub: 'gw-2', email: 'agentic@example.com' }, {});
    const headers = {
      'x-curio-assertion': token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const init = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aperture', version: '1' } },
        }),
      }),
    );
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId as string },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );
    const list = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId as string },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      }),
    );
    const parsed = (await list.json()) as { result: { tools: { name: string }[] } };
    const names = parsed.result.tools.map((tool) => tool.name);
    expect(names).toContain('curio_get');
    // Scope ceiling is curio:read only: write/share/delete tools stay hidden.
    expect(names).not.toContain('curio_create');
    expect(names).not.toContain('curio_share');
    expect(names).not.toContain('curio_delete');
  });

  it('lets a curio_ bearer token win over plugin identity with its own narrower scopes', async () => {
    harness = await createHarness({
      env: pluginHarnessEnv({ GATEWAY_MCP_DEFAULT_SCOPES: 'curio:read,curio:write,curio:export' }),
    });
    const user = await harness.curio.deps.auth.provisionUser('dual@example.com');
    const token = await sessionFor(harness, 'dual@example.com');
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${token.cookie}` },
      body: JSON.stringify({ name: 'narrow', scopes: ['curio:read'] }),
    });
    expect(minted.status).toBe(201);
    const raw = (minted.body as { token: string }).token;

    const gateway = await gatewayToken({ sub: 'gw-dual', email: 'dual@example.com' });
    const me = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${raw}`, 'x-curio-assertion': gateway },
    });
    const body = me.body as { via: string; auth_source: string; token: { scopes: string[] } | null; user: { id: string } };
    expect(body.via).toBe('agent');
    expect(body.auth_source).toBe('token');
    expect(body.user.id).toBe(user.id);
    expect(body.token?.scopes).toEqual(['curio:read']);
  });

  it('requires Sec-Fetch-Site: same-origin plus the confirmation code for passwordless approvals', async () => {
    harness = await createHarness({ env: pluginHarnessEnv() });
    const owner = await harness.curio.deps.auth.provisionUser('owner@example.com');
    const artifact = await harness.curio.deps.artifacts.create(
      {
        kind: 'agent',
        userId: owner.id,
        email: owner.email,
        user: owner,
        scopes: [],
        artifactScope: null,
        tokenId: null,
        tokenName: null,
        sessionId: null,
        clientSessionId: null,
        clientName: 'agent',
        via: 'agent',
        ip: null,
        userAgent: null,
      },
      { type: 'text/markdown', title: 'Shared doc', content: '# shared' },
    );
    const stored = await harness.repo.findArtifactBySlug(artifact.slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: stored!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'reader@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.id,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const pending = await harness.curio.deps.confirmations.gate({
      actor: {
        kind: 'agent',
        userId: owner.id,
        email: owner.email,
        user: owner,
        scopes: ['curio:share'],
        artifactScope: null,
        tokenId: null,
        tokenName: 'agent-token',
        sessionId: null,
        clientSessionId: null,
        clientName: 'agent',
        via: 'agent',
        ip: null,
        userAgent: null,
      },
      kind: 'share',
      artifact: stored!,
      summary: 'Share the doc with someone',
      payload: { emails: ['someone@example.com'], role: 'viewer' },
    });
    expect(pending).toBeTruthy();

    // The owner authenticates through the gateway plugin (cookie-less, via: "web").
    const gateway = await gatewayToken({ sub: 'gw-owner', email: 'owner@example.com' });
    const approveUrl = `/api/v1/confirmations/${pending!.id}/approve`;

    const noHeaders = await jsonRequest(harness.app, approveUrl, {
      method: 'POST',
      headers: { 'x-curio-assertion': gateway },
      body: JSON.stringify({}),
    });
    expect(noHeaders.status).toBe(403);
    expect((noHeaders.body as { error: string }).error).toBe('confirmation_code_required');

    const noCode = await jsonRequest(harness.app, approveUrl, {
      method: 'POST',
      headers: { 'x-curio-assertion': gateway, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({}),
    });
    expect(noCode.status).toBe(403);

    const wrongCode = await jsonRequest(harness.app, approveUrl, {
      method: 'POST',
      headers: { 'x-curio-assertion': gateway, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ code: 'ZZZZZZ' }),
    });
    expect(wrongCode.status).toBe(403);

    const crossSite = await jsonRequest(harness.app, approveUrl, {
      method: 'POST',
      headers: { 'x-curio-assertion': gateway, 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ code: pending!.code }),
    });
    expect(crossSite.status).toBe(403);

    const approved = await jsonRequest(harness.app, approveUrl, {
      method: 'POST',
      headers: { 'x-curio-assertion': gateway, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ code: pending!.code }),
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((approved.body as { resolution: string }).resolution).toBe('approved');
  });
});
