# Authentication & Identity Modes

Curio supports pluggable authentication behind one internal `users` table (keyed by immutable `user_id`), so RBAC, grants, personal storage, audit logs, and `HL-2` confirmations work identically across every mode.

## Table of Contents

- [Local Dev Mode (`AUTH_MODE=local`)](#local-dev-mode-auth_modelocal)
- [Magic Links (`AUTH_MODE=magic_link`)](#magic-links-auth_modemagic_link)
- [OIDC / SSO (`AUTH_MODE=oidc` or `hybrid`)](#oidc--sso-auth_modeoidc-or-hybrid)
  - [OIDC Group Claims](#oidc-group-claims)
  - [Okta Example](#okta-example)
  - [Keycloak Example](#keycloak-example)
- [External Identity & Gateway Auth Plugins (`AUTH_MODE=plugin`)](#external-identity--gateway-auth-plugins-auth_modeplugin)
  - [`tailscale` Adapter](#tailscale-adapter-direct-tailnet-whois-or-tailscale-serve)
  - [`gateway-assertion` Adapter (Aperture, Envoy Gateway, Cloudflare Access)](#gateway-assertion-adapter-aperture-cloudflare-access-pomerium-ai-webuis)
  - [Custom External ESM Plugin](#custom-external-esm-plugin)
  - [Plugin Security Invariants](#plugin-security-invariants)
- [OAuth 2.1 for MCP Clients](#oauth-21-for-mcp-clients)
- [Invite Delivery: Magic Link or SSO Notice](#invite-delivery-magic-link-or-sso-notice)
- [Email Aliases & SCIM 2.0 Provisioning](#email-aliases--scim-20-provisioning)

| `AUTH_MODE` | Best for | SMTP required? |
|---|---|---|
| `local` | 60-second local evaluation & single-developer machines | No (messages spool to the local mail sink) |
| `magic_link` | Default self-hosted team mode with external email invites | Yes (in production) |
| `oidc` | Internal SSO (Google, GitHub, Okta, Authentik, Tailscale OIDC); invites are link-less SSO notices | Optional (notices are emailed when set) |
| `hybrid` | Internal OIDC + external magic-link invites; delivery chosen per domain via `POLICY_SSO_DOMAINS` | Yes (in production) |
| `plugin` | Tailscale `WhoIs`, `tailscale serve`, Aperture, Cloudflare Access, custom ESM; invites are link-less SSO notices | No (grants auto-activate) |

---

## Local Dev Mode (`AUTH_MODE=local`)

Zero-SMTP mode for local evaluation:

```bash
BASE_URL=http://localhost:3000
AUTH_MODE=local
SQLITE_PATH=.data/curio.db
SESSION_SECRET=$(openssl rand -base64 32)
OPERATOR_EMAILS=you@localhost
```

- **Loopback guard**: `POST /auth/local-login` inspects the real TCP socket peer address (never `X-Forwarded-For` or `Host`) and refuses non-loopback peers unless `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true` is set.
- **Docker containers**: Because Docker routes published ports via the bridge gateway IP, bind the published port strictly to loopback (`-p 127.0.0.1:3000:3000`) and set `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true`.
- **Auto-login (optional)**: Set `LOCAL_DEV_AUTO_LOGIN=true` (and optional `LOCAL_DEV_EMAIL=dev@localhost`) to resolve anonymous loopback requests as a local developer without clicking Sign in. Startup fails if `LOCAL_DEV_AUTO_LOGIN=true` is combined with a non-loopback `HOST` without `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true`.
- **Local mail sink**: without SMTP, no message is printed. Sign-in and invite messages are spooled as `0600` JSON files in an owner-only (`0700`) directory: `EMAIL_SINK_DIR`, by default `mail/` beside `ASSETS_DIR`. Each message is one `<delivery_id>.json` holding `kind`, `to`, `subject`, `text` and `html`; open the newest file for the address you want to sign in as and follow its link to finish local sign-in. The log records only the delivery id, the kind and the status (`email_local_sink`). Never point the sink at a shared directory: the files hold sign-in links. The same sink receives invites and confirmation notices in local mode. Exclude it from backups. With SMTP unset, startup and hourly sweeps remove completed messages after `EMAIL_SINK_RETENTION_HOURS` (default 24). This does not change link expiry. When switching to SMTP, remove old local deliveries securely; the sink is no longer swept.
- **Test user (non-operator)**: `LOCAL_TEST_USER_EMAIL` (default `tester@localhost`) names a regular account for probes, smoke tests, and scripted checks, so automated traffic never runs as the operator. Sign in with `POST /auth/local-login` and `{"email":"tester@localhost"}`; `docker-compose.dev.yml` sets the variable for you. Every other `@localhost` address is promoted to operator on sign-in, but this one never is (a row promoted by an earlier sign-in is demoted), and the server refuses to start if the address is also listed in `OPERATOR_EMAILS`. Requests made with that session get the same `403` denials as any other member on operator routes.

---

## Magic Links (`AUTH_MODE=magic_link`)

Default production mode for teams that invite external collaborators by email:

```bash
BASE_URL=https://curio.example.com
AUTH_MODE=magic_link
SESSION_SECRET=$(openssl rand -base64 32)
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=curio
SMTP_PASSWORD=replace-me
SMTP_FROM=curio@example.com
SMTP_FROM_NAME=Curio
SMTP_TLS=true
MAGIC_LINK_TTL_MINUTES=15
SESSION_TTL_DAYS=30
```

- **Scanner-safe redemption (`AUTH-2`)**: `GET /auth/verify?token=...` is strictly read-only and never consumes the token. Only `POST /auth/verify` atomically redeems it, rotates the session ID, and sets an `HttpOnly; SameSite=Lax` (`Secure` under HTTPS) cookie.
- **Rate limits (`AUTH-4`)**: Magic-link generation is capped per IP (10/hr), per target email (5/hr), and per artifact (20/day).
- **Local email testing**: `docker compose -f docker-compose.dev.yml up --build` runs Mailpit on `http://localhost:8025`.

---

## OIDC / SSO (`AUTH_MODE=oidc` or `hybrid`)

Standard OIDC discovery with PKCE:

```bash
BASE_URL=https://curio.example.com
AUTH_MODE=oidc            # or "hybrid" to also allow magic-link invites for external domains
SESSION_SECRET=$(openssl rand -base64 32)
OIDC_ISSUER=https://accounts.google.com   # Okta, Authentik, Keycloak, GitHub, etc.
OIDC_CLIENT_ID=your-client-id
OIDC_CLIENT_SECRET=your-client-secret
OPERATOR_EMAILS=admin@example.com
```

- Register **`${BASE_URL}/auth/oidc/callback`** as the redirect URI in your identity provider.
- Curio verifies the ID token and `email_verified`, maps the normalized email to `users` (or verified `user_aliases`), activates pending email grants, and creates a server-side session. If your IdP omits the `email_verified` claim from its ID tokens, set `OIDC_REQUIRE_EMAIL_VERIFIED=false` (an explicit `email_verified: false` is still rejected).
- Native OIDC requests `openid email profile` and maps `email`, `email_verified`, and `name`. Groups can be synced from OIDC claims (see [OIDC Group Claims](#oidc-group-claims)), paired with **SCIM 2.0** (see [Email Aliases & SCIM 2.0 Provisioning](#email-aliases--scim-20-provisioning)), or managed in `/admin`.

### OIDC Group Claims

Deployments using `AUTH_MODE=oidc` or `hybrid` can sync IdP groups without SCIM:

| Variable | Default | Purpose |
|---|---|---|
| `OIDC_SCOPES` | `openid email profile` | Space/comma-separated scopes requested at sign-in. When `OIDC_GROUP_PATTERNS` is set, Curio automatically adds `groups` unless `OIDC_SCOPES` is set explicitly. |
| `OIDC_GROUP_CLAIM` | `groups` | Claim carrying the user's group names, accepting a string array or a single string. Curio checks the exact claim key first (e.g. `cognito:groups`), then falls back to dot-separated nested paths (e.g. `realm_access.roles`). |
| `OIDC_GROUP_PATTERNS` | empty | Comma- or newline-separated allowlist of group names to sync. Empty disables OIDC group sync. |
| `OIDC_FETCH_USERINFO` | `true` | When the group claim is absent from the ID token, query the IdP's UserInfo endpoint for it. |

Patterns are either globs — `*` and `?` only (brackets are literal), matched case-insensitively against the full group name, e.g. `curio-*` — or `/regex/[i]` patterns such as `/^eng-(platform|web)$/i`, matched with regex semantics (standard `RegExp.test`, so anchor with `^` and `$` for a full match; case-insensitive when the `i` flag is present). Regex patterns are compiled and validated at startup with ReDoS guards; an invalid pattern fails startup.

Incoming group names must also pass Curio's strict group name rule (`^[a-z0-9][a-z0-9 _.-]{0,63}$/i`). Invalid claim values are skipped without logging the raw claim string.

Matching groups are synced on every OIDC login, including the first sign-in, **before** the session is created. New groups are auto-created with `source: "oidc"`; operators can also pre-create `oidc` groups in **Operator → Groups** (or `POST /api/v1/admin/groups`) so artifacts and folders shared to a group are accessible on a member's very first login. On later logins, memberships for `oidc`-sourced groups that no longer match are removed and their live streams are revoked immediately (within 1 s), matching the grant revocation guarantee. `local`, `scim`, and `plugin` groups and memberships are never modified by OIDC sync.

### Okta Example

1. In Okta Admin Console, go to **Applications → Create App Integration → OIDC - OpenID Connect → Web Application**.
2. Set **Grant type** to **Authorization Code** (PKCE is enforced by Curio automatically).
3. Set **Sign-in redirect URIs** to `https://curio.example.com/auth/oidc/callback`.
4. Assign your users or groups to the app, then copy **Client ID**, **Client secret**, and your authorization server issuer URL:

```bash
BASE_URL=https://curio.example.com
AUTH_MODE=oidc
SESSION_SECRET=$(openssl rand -base64 32)
OIDC_ISSUER=https://your-org.okta.com/oauth2/default
OIDC_CLIENT_ID=0oa...
OIDC_CLIENT_SECRET=...
OPERATOR_EMAILS=admin@company.com
```

Okta emits `email_verified: true` by default on the default authorization server. For group-based sharing, either enable **SCIM 2.0** provisioning on the Okta app pointing at `${BASE_URL}/scim/v2`, or configure `OIDC_GROUP_PATTERNS` (and add a `groups` claim mapping to your authorization server).

### Keycloak Example

1. In your Keycloak realm, go to **Clients → Create client → OpenID Connect**.
2. Enable **Client authentication** (confidential client) and **Standard flow**; under **Advanced → Proof Key for Code Exchange Code Challenge Method**, leave empty or select **S256**.
3. Set **Valid redirect URIs** to `https://curio.example.com/auth/oidc/callback` and **Web origins** to `https://curio.example.com`.
4. Ensure users have **Email verified = On** (by default Curio rejects ID tokens where `email_verified` is missing or `false`; set `OIDC_REQUIRE_EMAIL_VERIFIED=false` only if your IdP omits the claim).
5. Copy the client secret from the **Credentials** tab:

```bash
BASE_URL=https://curio.example.com
AUTH_MODE=oidc
SESSION_SECRET=$(openssl rand -base64 32)
OIDC_ISSUER=https://keycloak.example.com/realms/your-realm
OIDC_CLIENT_ID=curio
OIDC_CLIENT_SECRET=...
OPERATOR_EMAILS=admin@company.com
```

---

## External Identity & Gateway Auth Plugins (`AUTH_MODE=plugin`)

Delegate sign-in to an upstream tailnet, identity-aware proxy, or AI gateway while keeping Curio's RBAC, grants, audit log, and `HL-2` confirmations intact.

Set `AUTH_MODE=plugin` (or set `AUTH_PLUGIN_HYBRID=true` alongside `magic_link`/`oidc` to allow both plugin auth and built-in sign-in).

### `tailscale` Adapter (Direct Tailnet `WhoIs` or `tailscale serve`)

**Mode A — Direct `tailscaled` LocalAPI `WhoIs` (recommended, zero header trust):**

```bash
BASE_URL=https://curio.your-tailnet.ts.net
AUTH_MODE=plugin
AUTH_PLUGIN=tailscale
TAILSCALE_SOCKET_PATH=/var/run/tailscale/tailscaled.sock
TAILSCALE_CAP_KEY=curio.dev/cap/auth
GATEWAY_MCP_DEFAULT_SCOPES=curio:read,curio:write,curio:export
OPERATOR_EMAILS=you@company.com
```

Curio queries `GET /localapi/v0/whois?addr=<socket_ip>:<socket_port>` over the Unix socket (cached 30 s) and maps `UserProfile.LoginName` (email) + `UserProfile.ID` to `users` + `external_identities`. Tailnet grants under `TAILSCALE_CAP_KEY` can optionally supply `{ "is_operator": true, "mcp_scopes": [...], "groups": [...] }`.

**Mode B — `tailscale serve` headers (strictly loopback-only):**

```bash
HOST=127.0.0.1
BASE_URL=https://curio.your-tailnet.ts.net
AUTH_MODE=plugin
AUTH_PLUGIN=tailscale
TAILSCALE_SERVE_HEADERS=true
```

Curio reads `Tailscale-User-Login` / `Tailscale-User-Name` and **refuses to start** if `HOST` is not loopback (and rejects any non-loopback socket peer at runtime).

### `gateway-assertion` Adapter (Aperture, Cloudflare Access, Pomerium, AI WebUIs)

**Mode A — Signed JWT assertion via JWKS or HMAC (recommended):**

```bash
BASE_URL=https://curio.example.com
AUTH_MODE=plugin
AUTH_PLUGIN=gateway-assertion
GATEWAY_JWKS_URL=https://gateway.example.com/.well-known/jwks.json
# Or shared secret: GATEWAY_JWT_SECRET=<32+ bytes>
GATEWAY_JWT_ISSUER=https://gateway.example.com
GATEWAY_JWT_AUDIENCE=curio
GATEWAY_JWT_HEADER=x-curio-assertion   # or Authorization: Bearer <jwt> (non-curio_)
GATEWAY_MCP_DEFAULT_SCOPES=curio:read,curio:write,curio:export
```

**Mode B — Trusted gateway peer (Tailscale Aperture / private CIDR proxy):**

```bash
BASE_URL=https://curio.your-tailnet.ts.net
AUTH_MODE=plugin
AUTH_PLUGIN=gateway-assertion
TRUSTED_GATEWAY_TAGS=tag:aperture-gateway
TAILSCALE_SOCKET_PATH=/var/run/tailscale/tailscaled.sock
# Or IP allowlist: TRUSTED_PROXY_CIDRS=10.0.0.0/8,100.64.0.0/10
GATEWAY_USER_EMAIL_HEADER=x-forwarded-email
GATEWAY_USER_NAME_HEADER=x-forwarded-user
```

Startup **fails closed** if neither JWT verification nor CIDR/tag peer verification is configured.

#### Envoy Gateway v1.5 OIDC (`SecurityPolicy`)

By default, Envoy Gateway v1.5's `SecurityPolicy.spec.oidc` stores tokens in `IdToken-*`/`AccessToken-*` cookies without forwarding an identity header upstream. Pair it with `gateway-assertion` in one of two ways:

- **JWT verification (recommended)**: Set `forwardAccessToken: true` on `spec.oidc` (when your IdP issues JWT access tokens containing `sub` and `email`/`preferred_username`/`upn`) and configure Curio with `GATEWAY_JWKS_URL`, `GATEWAY_JWT_ISSUER`, and `GATEWAY_JWT_AUDIENCE`.
- **Trusted proxy headers**: Add `spec.jwt` with `claimToHeaders` mapping `email` → `x-forwarded-email` and `name` → `x-forwarded-user`, and set `TRUSTED_PROXY_CIDRS` on Curio to your Envoy proxy pod CIDR.

Example Envoy Gateway v1.5 `SecurityPolicy` scoped only to the browser `HTTPRoute`:

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: curio-oidc
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: curio-web
  oidc:
    provider:
      issuer: https://your-org.okta.com/oauth2/default
    clientID: curio-gateway
    clientSecret:
      name: curio-oidc-secret
    redirectURL: https://curio.example.com/oauth2/callback
    logoutPath: /logout
    forwardAccessToken: true
```

**Required route exclusions when terminating OIDC at Envoy Gateway:**
- Keep **`RENDER_ORIGIN`** (`/r/*`, `/vendor/*`, `/assets/*`) on a separate `HTTPRoute` with **no** `SecurityPolicy` — sandbox frames use short-lived HMAC tokens (`RD-2`).
- Keep **`/mcp`**, **`/oauth/*`**, **`/healthz`**, and **`/readyz`** outside the browser-redirect OIDC policy so headless MCP agents (`Authorization: Bearer curio_...` / OAuth 2.1) and Kubernetes probes are not redirected to your IdP.
- Ensure your `HTTPRoute` forwards WebSocket upgrades (`Upgrade: websocket`) for `/ws/collab/*` while preserving the browser's `Origin` header.

> If you don't need Envoy Gateway to own browser login, using Curio's native `AUTH_MODE=oidc` (see [OIDC / SSO](#oidc--sso-auth_modeoidc-or-hybrid)) behind plain Envoy TLS/routing avoids split-route `SecurityPolicy` rules.

### Custom External ESM Plugin

Point `AUTH_PLUGIN` at a local `.js`/`.mjs` file whose default export implements `CurioIdentityPlugin`:

```js
export default {
  name: 'my-gateway',
  async authenticate(req, peer) {
    // Return null to fall through to anonymous, or return a ResolvedIdentity:
    return {
      provider: 'my-gateway',
      externalId: 'user-123',
      email: 'alice@company.com',
      displayName: 'Alice',
      isOperator: false,
      mcpScopes: ['curio:read', 'curio:write', 'curio:export'],
      groups: ['engineering'],
    };
  },
  async notify(event) {
    // Optional: deliver invites & HL-2 confirmations to Slack/Aperture when SMTP is unset
  },
};
```

### Plugin Security Invariants
- **Precedence**: `Authorization: Bearer curio_...` always wins over session cookies and plugins (a plugin can never widen a scoped token).
- **MCP forced to agent**: Any plugin-authenticated request to `/mcp` resolves as `via: "agent"` with `GATEWAY_MCP_DEFAULT_SCOPES` (or JWT `scp` / Tailscale `CapMap` override).
- **Passwordless `HL-2` anti-self-approval**: Under cookie-less plugin auth, `POST /api/v1/confirmations/:id/approve` requires both `Sec-Fetch-Site: same-origin` and the human-readable `code` displayed on the confirmation page.
- **Zero-SMTP grant activation**: Pending email grants auto-activate on the grantee's first authenticated plugin request.
- **`RENDER_ORIGIN` isolation**: `RENDER_ORIGIN` stays completely outside plugin auth and continues using short-lived HMAC render tokens.
- **Live WebSocket co-editing (`/ws/collab/:slug`)**: Authenticates via the active plugin using the real TCP socket peer and strict `Origin === BASE_URL` (query tokens are ignored). Upstream gateways (Aperture, Envoy Gateway, Tailscale) must proxy `Upgrade: websocket` and preserve `Origin` alongside the identity header or JWT.

---

## OAuth 2.1 for MCP Clients

MCP hosts authenticate to `${BASE_URL}/mcp` through Curio's built-in OAuth 2.1 server: discovery at `/.well-known/oauth-protected-resource` (and `/mcp`), `/.well-known/oauth-authorization-server`, dynamic client registration (`POST /oauth/register`), authorization code + PKCE S256, the device grant, and rotating refresh tokens. Dynamic registration is always available and works without any outbound network calls.

### Client ID Metadata Documents (CIMD)

MCP hosts that present a `client_id` URL (Claude Code and other MCP 2026-07-28 clients) are supported only when `OAUTH_CLIENT_METADATA_ENABLED=true`. The setting defaults to `false` on purpose: Curio promises no outbound HTTP calls unless configured, and an egress-blocked server that advertised CIMD would fail sign-in that works today through dynamic registration. When enabled, the authorization-server metadata advertises `client_id_metadata_document_supported: true`; dynamic registration is unchanged in both modes.

When enabled, Curio fetches a document only from `GET` or `POST /oauth/authorize` for an already signed-in human, never from the token endpoint or an anonymous request. The `client_id` URL must be `https://` with a path beyond `/`, at most 2048 characters, with no fragment, userinfo, dot segments or port component, and is kept and compared as the exact original string. The host is resolved once; any resolved address that is not public unicast is refused (loopback, private, CGNAT, link-local, ULA, multicast, unspecified, reserved, benchmarking, documentation, IPv4-mapped/compatible, NAT64, 6to4 embedding a non-public IPv4). IP-literal hosts are refused. Curio connects to the validated address with a pinned lookup and normal SNI/certificate checks, so DNS rebinding cannot win; redirects, cookies, credentials and proxies are not used, the whole request has a 5 s deadline, the body is capped at 16 KiB while streaming, only `200` with `application/json` is accepted, and every failure returns one uniform error to the browser. The response body is never logged or returned.

The document must repeat the exact `client_id` string, carry a required `client_name` (trimmed, control and bidi characters removed, capped at 100 characters), list 1–20 `redirect_uris` that pass the same rules as dynamic registration, omit `client_secret`, use `token_endpoint_auth_method` absent or `none`, and if present include `authorization_code` in `grant_types` and `code` in `response_types`. Unknown fields and URLs such as `logo_uri` are ignored and never fetched or rendered.

Lookups are rate-limited to 10 per minute per user with a uniform `429`, single-flighted per URL, and cached in memory for at most 100 documents. `Cache-Control: max-age` is honoured clamped to 5 minutes – 24 hours; `no-store` (and `no-cache`) is not cached; failures are never cached. The consent page shows the escaped `client_id` host as the verified part, labels the name self-reported, and — for loopback `redirect_uri`s — warns that any program on this computer could be asking.

The validated client is persisted into `oauth_clients` (with `id` equal to the exact URL) only when the user approves; a denial leaves no row. The approval is audited as `oauth.client_metadata_approved` with the `client_id` host and name only. `POST /oauth/authorize` re-resolves the document and re-validates `redirect_uri` instead of trusting the form, and a document changed later does not affect already issued refresh tokens. Redirect matching stays exact for registered clients; CIMD clients additionally allow the RFC 8252 loopback exception: for `http://` with host `127.0.0.1`, `[::1]` or `localhost`, the port may differ when scheme, host, path and query are identical.

### RFC 9207 issuer identification

The authorization-server metadata advertises `authorization_response_iss_parameter_supported: true`, and every authorization response redirect — success, `access_denied` and other errors — carries `iss=<issuer>` (`BASE_URL`). `curio-mcp login` accepts the extra parameter in its loopback callback.

---

## Invite Delivery: Magic Link or SSO Notice

An existing signed-in browser session can pick up a new email grant by opening **Shared with me** or the artifact. Only exact primary emails and verified aliases qualify. A bearer token cannot accept an invitation. This does not consume a magic link or change the sign-in policy.

Sharing an artifact by email creates a pending grant and tells the recipient. There are two ways to tell them (`AUTH-7`):

| Delivery | What the recipient gets | How they sign in |
|---|---|---|
| `magic_link` | An email with a single-use sign-in link (`MAGIC_LINK_TTL_MINUTES`, 15 min default) | Clicking the link, no IdP involved |
| `sso` | An email (or `identityPlugin.notify`) with the artifact URL and **no token** | OIDC or the identity plugin; the grant activates on their first sign-in |

**The auth mode sets the ceiling.** A deployment can only use deliveries its mode can redeem:

| `AUTH_MODE` | Deliveries available |
|---|---|
| `magic_link`, `local` | `magic_link` only |
| `oidc`, `plugin` | `sso` only |
| `hybrid`, or any mode with `AUTH_PLUGIN_HYBRID=true` | both |

In `oidc` and `plugin` modes no invite or sign-in magic link is ever issued, and `POST /auth/verify` refuses one that was minted earlier (reason `sso_required`, token left unconsumed). The IdP stays the only way in. Alias verification links (`POST /api/v1/aliases`) remain available because they prove inbox ownership for an account that already signed in.

**Policy sets the default within the ceiling.** In `hybrid` modes the default is chosen per recipient domain:

```bash
POLICY_SSO_DOMAINS=company.com,subsidiary.com   # these addresses get the sso notice
# everyone else gets a magic_link
POLICY_INVITE_DELIVERY_OVERRIDE=false           # may a sharer flip the default?
```

Both are live-configurable in **Operator → Policies**. An address in `POLICY_SSO_DOMAINS` can **never** receive a magic link, whatever the sharer asks for: the share request fails with `400 sso_required`, `POST /auth/magic-link` answers with the usual uniform "check your email" without minting anything, and `POST /auth/verify` refuses a token for that address even if it was issued before the domain was added. If `POLICY_SSO_DOMAINS` names a domain but the deployment has no SSO sign-in, the server warns at startup and share requests to that domain fail with `400 sso_unavailable` before any grant row is written.

**The share picks within the policy.** `POST /api/v1/artifacts/:slug/share` and `curio_share` accept an optional `delivery: "magic_link" | "sso"`; omit it for the default. Each result reports the `delivery` used. A signed-in human may deviate from the default only when `POLICY_INVITE_DELIVERY_OVERRIDE=true` (`403 invite_delivery_override_denied` otherwise); an agent may never deviate, and the refusal happens before any `HL-2` confirmation is queued. The Share dialog shows "Recipient signs in with" only when a choice actually exists for the typed address.

Users who first signed in by magic link and later sign in with SSO (or the reverse, where allowed) land on the same `user_id`: every sign-in path resolves the normalized email against `users` and verified `user_aliases` before provisioning.

**Which path signed a session in is recorded, and enforced.** Every session row stores its `auth_method` (`magic_link`, `oidc`, or `local`; cookie-less plugin identities report `plugin`), returned by `GET /api/v1/sessions` and shown as a badge under **Settings → Active sessions**. Adding a domain to `POLICY_SSO_DOMAINS` (env or Operator → Policies) immediately signs out every live magic-link session whose primary email is in that domain: the policy reconciliation reports `ssoSessionsRevoked`, writes one `policy.sso_sessions_revoked` audit row per affected user, and leaves SSO and other-domain sessions untouched. Those users simply sign in again through SSO and land on the same account. Rows created before the column existed show as "Unknown sign-in" and are not swept, since their origin is unknown; revoke them by hand if in doubt.

The same sweep drops any **verified alias** in the added domain (`ssoAliasesRemoved`, audited as `policy.sso_alias_removed`). Without this, someone whose primary address is `bob@gmail.com` but who had verified `bob@company.com` as an alias could keep reaching `company.com`-targeted grants through a gmail magic-link session. After the sweep those grants no longer match; the user signs in through SSO as `bob@company.com` to get them back on that identity. New alias verification for an SSO-only domain is refused outright.

**Revocation closes live streams, not just the next request.** Whether a session is revoked from Settings, by the SSO-domain sweep, or by SCIM/operator deactivation, every SSE event stream, Yjs co-editing socket (`/ws/collab/:slug`, close code `4003 access_revoked`), and agent-inbox stream opened with that cookie is closed immediately, on every replica (the broker fans the revocation out over the Postgres bus). Streams opened with an API token, a plugin identity, or anonymously are not session-backed and are unaffected; the user's other sessions stay open.

**Revoking an API token does the mirror image.** Revoke a token in Settings, by "revoke all", or through SCIM or operator deactivation, and every stream and MCP session that token authenticated ends at once, on every replica: its SSE event streams and agent-inbox streams, its MCP session and the resource subscriptions that session held. Browser-session streams, other tokens of the same user, and plugin or anonymous streams are untouched, and session revocation never closes a token-backed stream. A revoked credential is refused on its next request (`401` on `/mcp`), and a fresh credential can open a session and subscribe again.

---

## Email Aliases & SCIM 2.0 Provisioning

- **Email Aliases (`AUTH-5`)**: Users can add and verify secondary emails in **Settings → Email aliases**. Grants targeting any verified alias attach to the same `user_id`, and personal KV storage stays bound to `user_id`.
- **OIDC group sync (`AC-7`)**: `OIDC_GROUP_PATTERNS`, `OIDC_GROUP_CLAIM`, and `OIDC_SCOPES` sync matching IdP groups on every sign-in into `oidc`-sourced groups, without disturbing `local`, `scim`, or `plugin` groups. See [OIDC Group Claims](#oidc-group-claims).
- **SCIM 2.0 (`AC-7`)**: Mint a SCIM bearer token in **Operator → Groups & SCIM** and point your IdP (Okta, Entra ID, Authentik) at `${BASE_URL}/scim/v2`:
  - `GET /scim/v2/ServiceProviderConfig`
  - `GET/POST/PUT/PATCH/DELETE /scim/v2/Users` (deactivating a user immediately revokes sessions, tokens, pending invites, and group memberships)
  - `GET/POST/PUT/PATCH/DELETE /scim/v2/Groups` (removing a group member immediately revokes inherited access and closes open SSE/Yjs streams within 1 s).
