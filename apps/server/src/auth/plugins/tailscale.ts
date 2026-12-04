/**
 * Built-in `tailscale` identity adapter (AUTH-6).
 *
 * Default mode queries `tailscaled`'s LocalAPI `WhoIs` for the socket peer, so no header is
 * ever trusted. The optional `tailscale serve` mode reads `Tailscale-User-*` headers and is
 * only accepted on a loopback socket peer (config.ts refuses to boot otherwise).
 */

import { request } from 'node:http';
import { isLoopbackAddress, hostPort, type PeerInfo } from './peer.js';
import type { CurioIdentityPlugin, ResolvedIdentity } from './types.js';

export interface TailscaleWhoIsProfile {
  ID?: number | string;
  LoginName?: string;
  DisplayName?: string;
}

export interface TailscaleWhoIsNode {
  ID?: string;
  Name?: string;
  Tags?: string[];
}

export interface TailscaleWhoIsResponse {
  UserProfile?: TailscaleWhoIsProfile;
  Node?: TailscaleWhoIsNode;
  CapMap?: Record<string, unknown>;
}

export interface TailscalePluginOptions {
  socketPath: string;
  capKey: string;
  serveHeaders: boolean;
  /** Injectable WhoIs lookup (tests use a mock Unix-domain HTTP server). */
  whois?: (address: string) => Promise<TailscaleWhoIsResponse | null>;
  now?: () => number;
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
}

export const WHOIS_CACHE_TTL_MS = 30_000;

/** Capability payload tailnet grants attach under `TAILSCALE_CAP_KEY`. */
interface CurioCapability {
  is_operator?: unknown;
  mcp_scopes?: unknown;
  groups?: unknown;
  email?: unknown;
}

function firstObject(value: unknown): CurioCapability | null {
  const entry = Array.isArray(value) ? value[0] : value;
  if (typeof entry === 'object' && entry !== null) return entry as CurioCapability;
  return null;
}

function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}

export class TailscaleIdentityPlugin implements CurioIdentityPlugin {
  readonly name = 'tailscale';
  private readonly cache = new Map<string, { at: number; value: TailscaleWhoIsResponse | null }>();
  private readonly now: () => number;

  constructor(private readonly options: TailscalePluginOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  async authenticate(req: Request, peer: PeerInfo): Promise<ResolvedIdentity | null> {
    if (this.options.serveHeaders) return this.fromHeaders(req, peer);
    if (!peer.address) return null;
    const response = await this.whois(hostPort(peer.address, peer.port));
    if (!response) return null;
    return this.fromWhoIs(response);
  }

  /** `tailscale serve` sets identity headers; only a loopback peer may present them. */
  private fromHeaders(req: Request, peer: PeerInfo): ResolvedIdentity | null {
    if (!isLoopbackAddress(peer.address)) {
      this.options.onWarn?.('tailscale_serve_headers_rejected', { peer: peer.address ?? 'unknown' });
      return null;
    }
    const login = req.headers.get('tailscale-user-login')?.trim();
    if (!login) return null;
    const name = req.headers.get('tailscale-user-name')?.trim();
    const externalId = req.headers.get('tailscale-user-id')?.trim() || login;
    return {
      provider: this.name,
      externalId,
      email: normalizeEmail(login),
      ...(name ? { displayName: name } : {}),
      clientName: 'tailscale',
    };
  }

  private fromWhoIs(response: TailscaleWhoIsResponse): ResolvedIdentity | null {
    const profile = response.UserProfile;
    // Tagged machine nodes have no user profile; they never authenticate as a human.
    if (!profile || (profile.ID === undefined && !profile.LoginName)) return null;
    const login = profile.LoginName ?? '';
    const capability = firstObject(response.CapMap?.[this.options.capKey]);
    const emailFromCap = typeof capability?.email === 'string' ? capability.email : null;
    const email = normalizeEmail(emailFromCap ?? login);
    if (!email.includes('@')) return null;
    const externalId = profile.ID !== undefined ? String(profile.ID) : login;
    const scopes = Array.isArray(capability?.mcp_scopes)
      ? capability.mcp_scopes.filter((scope): scope is string => typeof scope === 'string')
      : undefined;
    const groups = Array.isArray(capability?.groups)
      ? capability.groups.filter((group): group is string => typeof group === 'string')
      : undefined;
    return {
      provider: this.name,
      externalId,
      email,
      ...(profile.DisplayName ? { displayName: profile.DisplayName } : {}),
      ...(capability?.is_operator === true ? { isOperator: true } : {}),
      ...(scopes && scopes.length > 0 ? { mcpScopes: scopes as ResolvedIdentity['mcpScopes'] } : {}),
      ...(groups && groups.length > 0 ? { groups } : {}),
      clientName: 'tailscale',
    };
  }

  /** Cached WhoIs lookup (30 s), so a busy browser session does not hammer tailscaled. */
  private async whois(address: string): Promise<TailscaleWhoIsResponse | null> {
    const cached = this.cache.get(address);
    const now = this.now();
    if (cached && now - cached.at < WHOIS_CACHE_TTL_MS) return cached.value;
    let value: TailscaleWhoIsResponse | null = null;
    try {
      value = this.options.whois
        ? await this.options.whois(address)
        : await localApiWhoIs(this.options.socketPath, address);
    } catch (error) {
      this.options.onWarn?.('tailscale_whois_failed', { message: (error as Error).message });
      value = null;
    }
    this.cache.set(address, { at: now, value });
    if (this.cache.size > 1000) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
    return value;
  }
}

/**
 * `GET http://local-tailscaled.sock/localapi/v0/whois?addr=<ip:port>` over the Unix socket.
 * A 403/404 (unmapped peer) resolves to `null` rather than throwing.
 */
export function localApiWhoIs(
  socketPath: string,
  address: string,
  timeoutMs = 2000,
): Promise<TailscaleWhoIsResponse | null> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: `/localapi/v0/whois?addr=${encodeURIComponent(address)}`,
        method: 'GET',
        headers: { host: 'local-tailscaled.sock' },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode === 403 || res.statusCode === 404) {
            resolve(null);
            return;
          }
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`tailscaled WhoIs returned HTTP ${res.statusCode}`));
            return;
          }
          const body = Buffer.concat(chunks).toString('utf8');
          if (body.trim().length === 0) {
            resolve(null);
            return;
          }
          try {
            const parsed: unknown = JSON.parse(body);
            resolve(typeof parsed === 'object' && parsed !== null ? (parsed as TailscaleWhoIsResponse) : null);
          } catch {
            reject(new Error('tailscaled WhoIs returned invalid JSON'));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('tailscaled WhoIs timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}
