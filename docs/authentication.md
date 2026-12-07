# Authentication & Identity Modes

Curio supports pluggable authentication behind one internal `users` table (keyed by immutable `user_id`), so RBAC, grants, personal storage, audit logs, and `HL-2` confirmations work identically across every mode.

## Table of Contents

- [Local Dev Mode (`AUTH_MODE=local`)](#local-dev-mode-auth_modelocal)
- [Magic Links (`AUTH_MODE=magic_link`)](#magic-links-auth_modemagic_link)
- [OIDC / SSO (`AUTH_MODE=oidc` or `hybrid`)](#oidc--sso-auth_modeoidc-or-hybrid)
  - [Okta Example](#okta-example)
  - [Keycloak Example](#keycloak-example)
- [External Identity & Gateway Auth Plugins (`AUTH_MODE=plugin`)](#external-identity--gateway-auth-plugins-auth_modeplugin)
  - [`tailscale` Adapter](#tailscale-adapter-direct-tailnet-whois-or-tailscale-serve)
  - [`gateway-assertion` Adapter (Aperture, Envoy Gateway, Cloudflare Access)](#gateway-assertion-adapter-aperture-cloudflare-access-pomerium-ai-webuis)
  - [Custom External ESM Plugin](#custom-external-esm-plugin)
  - [Plugin Security Invariants](#plugin-security-invariants)
- [Email Aliases & SCIM 2.0 Provisioning](#email-aliases--scim-20-provisioning)

| `AUTH_MODE` | Best for | SMTP required? |
|---|---|---|
| `local` | 60-second local evaluation & single-developer machines | No (links print to stdout) |
| `magic_link` | Default self-hosted team mode with external email invites | Yes (in production) |
| `oidc` | Internal SSO (Google, GitHub, Okta, Authentik, Tailscale OIDC) | Optional |
| `hybrid` | Internal OIDC + external magic-link invites | Yes (in production) |
| `plugin` | Tailscale `WhoIs`, `tailscale serve`, Aperture, Cloudflare Access, custom ESM | No (grants auto-activate) |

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
AUTH_MODE=oidc            # or "hybrid" to keep magic links enabled for external invites
SESSION_SECRET=$(openssl rand -base64 32)
OIDC_ISSUER=https://accounts.google.com   # Okta, Authentik, Keycloak, GitHub, etc.
OIDC_CLIENT_ID=your-client-id
OIDC_CLIENT_SECRET=your-client-secret
OPERATOR_EMAILS=admin@example.com
```

- Register **`${BASE_URL}/auth/oidc/callback`** as the redirect URI in your identity provider.
- Curio verifies the ID token and `email_verified`, maps the normalized email to `users` (or verified `user_aliases`), activates pending email grants, and creates a server-side session.
- Native OIDC requests `openid email profile` and maps `email`, `email_verified`, and `name`. To sync IdP groups automatically, pair OIDC with **SCIM 2.0** (see [Email Aliases & SCIM 2.0 Provisioning](#email-aliases--scim-20-provisioning)) or manage groups in `/admin`.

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

Okta emits `email_verified: true` by default on the default authorization server. For group-based sharing, enable **SCIM 2.0** provisioning on the Okta app pointing at `${BASE_URL}/scim/v2`.

### Keycloak Example

1. In your Keycloak realm, go to **Clients → Create client → OpenID Connect**.
2. Enable **Client authentication** (confidential client) and **Standard flow**; under **Advanced → Proof Key for Code Exchange Code Challenge Method**, leave empty or select **S256**.
3. Set **Valid redirect URIs** to `https://curio.example.com/auth/oidc/callback` and **Web origins** to `https://curio.example.com`.
4. Ensure users have **Email verified = On** (Curio rejects ID tokens where `email_verified` is missing or `false`).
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

## Email Aliases & SCIM 2.0 Provisioning

- **Email Aliases (`AUTH-5`)**: Users can add and verify secondary emails in **Settings → Email aliases**. Grants targeting any verified alias attach to the same `user_id`, and personal KV storage stays bound to `user_id`.
- **SCIM 2.0 (`AC-7`)**: Mint a SCIM bearer token in **Operator → Groups & SCIM** and point your IdP (Okta, Entra ID, Authentik) at `${BASE_URL}/scim/v2`:
  - `GET /scim/v2/ServiceProviderConfig`
  - `GET/POST/PUT/PATCH/DELETE /scim/v2/Users` (deactivating a user immediately revokes sessions, tokens, pending invites, and group memberships)
  - `GET/POST/PUT/PATCH/DELETE /scim/v2/Groups` (removing a group member immediately revokes inherited access and closes open SSE/Yjs streams within 1 s).
