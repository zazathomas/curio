/**
 * Identity plugin loader (AUTH-6).
 *
 * Built-in adapters (`tailscale`, `gateway-assertion`) or an external ESM module referenced
 * by `AUTH_PLUGIN`. External modules are validated at startup so a malformed plugin fails
 * the boot instead of every request.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import { GatewayAssertionPlugin } from './gateway.js';
import { TailscaleIdentityPlugin, localApiWhoIs } from './tailscale.js';
import type { CurioIdentityPlugin } from './types.js';

export const BUILTIN_PLUGINS = ['tailscale', 'gateway-assertion'] as const;

function looksLikeModulePath(value: string): boolean {
  return value.startsWith('.') || value.startsWith('/') || /\.(?:mjs|js|cjs|ts)$/.test(value);
}

/** Structural validation of an externally loaded plugin (fail closed on any gap). */
export function assertIdentityPlugin(value: unknown, source: string): CurioIdentityPlugin {
  if (typeof value !== 'object' || value === null) {
    throw new Error(`AUTH_PLUGIN "${source}" must default-export an object implementing CurioIdentityPlugin.`);
  }
  const candidate = value as Partial<CurioIdentityPlugin>;
  if (typeof candidate.name !== 'string' || candidate.name.trim().length === 0) {
    throw new Error(`AUTH_PLUGIN "${source}" must expose a non-empty "name".`);
  }
  if (typeof candidate.authenticate !== 'function') {
    throw new Error(`AUTH_PLUGIN "${source}" must implement authenticate(req, peer).`);
  }
  if (candidate.notify !== undefined && typeof candidate.notify !== 'function') {
    throw new Error(`AUTH_PLUGIN "${source}" has a non-function notify; remove it or implement notify(event).`);
  }
  return candidate as CurioIdentityPlugin;
}

/** Build the configured plugin, or null when plugin auth is disabled. */
export async function loadIdentityPlugin(
  config: AppConfig,
  logger: Logger,
): Promise<CurioIdentityPlugin | null> {
  const name = config.authPlugin;
  if (!name) return null;
  const onWarn = (message: string, details?: Record<string, unknown>): void => logger.warn(message, details ?? {});

  if (name === 'tailscale') {
    const whois = (address: string) => localApiWhoIs(config.TAILSCALE_SOCKET_PATH, address);
    return new TailscaleIdentityPlugin({
      socketPath: config.TAILSCALE_SOCKET_PATH,
      capKey: config.TAILSCALE_CAP_KEY,
      serveHeaders: config.TAILSCALE_SERVE_HEADERS,
      whois,
      onWarn,
    });
  }

  if (name === 'gateway-assertion') {
    const peerWhois = config.TRUSTED_GATEWAY_TAGS.length > 0
      ? (address: string) => localApiWhoIs(config.TAILSCALE_SOCKET_PATH, address)
      : undefined;
    return new GatewayAssertionPlugin({
      jwtHeader: config.GATEWAY_JWT_HEADER.toLowerCase(),
      jwksUrl: config.GATEWAY_JWKS_URL,
      jwtSecret: config.GATEWAY_JWT_SECRET,
      issuer: config.GATEWAY_JWT_ISSUER,
      audience: config.GATEWAY_JWT_AUDIENCE,
      emailHeader: config.GATEWAY_USER_EMAIL_HEADER.toLowerCase(),
      nameHeader: config.GATEWAY_USER_NAME_HEADER.toLowerCase(),
      trustedProxyCidrs: config.TRUSTED_PROXY_CIDRS,
      trustedGatewayTags: config.TRUSTED_GATEWAY_TAGS,
      whois: peerWhois,
      onWarn,
    });
  }

  if (!looksLikeModulePath(name)) {
    throw new Error(
      `Unknown AUTH_PLUGIN "${name}". Use one of the built-ins (${BUILTIN_PLUGINS.join(', ')}) or a path to an ESM module that default-exports a CurioIdentityPlugin.`,
    );
  }

  const resolved = path.resolve(process.cwd(), name);
  const imported = (await import(pathToFileURL(resolved).href)) as { default?: unknown };
  const plugin = assertIdentityPlugin(imported.default, name);
  logger.info('identity_plugin_loaded', { plugin: plugin.name, module: name });
  return plugin;
}
