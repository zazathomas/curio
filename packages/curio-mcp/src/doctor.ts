/**
 * `curio-mcp doctor` — read-only diagnostics for the stdio connector and OAuth profile.
 *
 * Probes reachability, authentication, scopes and MCP capabilities with `GET`/`initialize`/
 * `tools/list` only: it never creates, updates or shares an artifact and never opens a mutating
 * side effect. Diagnostics go to the command's stdout (never the MCP protocol stream) and every
 * detail is passed through `redactDiagnostic`, so a server error that echoes a token cannot leak it.
 */

import { readCredentials } from './credentials.js';
import { safeFetch } from './oauth-client.js';
import { CLIENT_VERSION } from './version.js';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  MODERN_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
  isRecord,
} from './protocol.js';
import {
  authorizedFetch,
  createTokenProvider,
  type FetchLike,
  type TokenProvider,
} from './agent/token-provider.js';

export interface DoctorCheck {
  name: string;
  level: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface DoctorOptions {
  /** Explicit `--url`; defaults to `CURIO_URL` or the saved profile. */
  baseUrl?: string | undefined;
  /** Explicit `CURIO_TOKEN`; defaults to the environment. */
  token?: string | undefined;
  json?: boolean | undefined;
  fetchFn?: FetchLike | undefined;
  writeOut?: ((text: string) => void) | undefined;
  /** Per-probe deadline (default 5 s). */
  timeoutMs?: number | undefined;
  /** Skip the MCP capability probe (tests / offline diagnostics). */
  probeMcp?: boolean | undefined;
}

const RECOMMENDED_SCOPES = ['curio:read', 'curio:write', 'curio:comment'];

/**
 * Remove credential-shaped values from a diagnostic string. Doctor never prints protocol
 * payloads, and this is the second line of defence when a server puts a token in an error body.
 */
export function redactDiagnostic(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bcurio_[A-Za-z0-9]{4,}_[A-Za-z0-9_-]{8,}\b/g, 'curio_[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]')
    .replace(
      /("?(?:access_token|refresh_token|client_secret|code_verifier|device_code|authorization)"?\s*[:=]\s*)("?)[^"\s,}&]+\2/gi,
      '$1$2[redacted]$2',
    );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maskForLog(text: string): string {
  return redactDiagnostic(text);
}

interface JsonRpcEnvelope {
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { message?: string; code?: number; data?: unknown };
}

/** Parse a JSON or SSE JSON-RPC response; only the first envelope with a result/error is used. */
async function readRpcEnvelope(response: Response): Promise<JsonRpcEnvelope | null> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  const candidates: string[] = [];
  if (contentType.includes('text/event-stream') || /^\s*data:/m.test(text)) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim();
      if (data) candidates.push(data);
    }
  } else {
    candidates.push(text);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as JsonRpcEnvelope;
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    } catch {
      // Try the next SSE frame.
    }
  }
  return null;
}

function describeCapabilities(capabilities: Record<string, unknown> | undefined): string {
  if (!capabilities || Object.keys(capabilities).length === 0) return 'none advertised';
  return Object.entries(capabilities)
    .map(([name, value]) => {
      if (value && typeof value === 'object') {
        const flags = Object.keys(value as Record<string, unknown>);
        return flags.length > 0 ? `${name} (${flags.join(', ')})` : name;
      }
      return name;
    })
    .join(', ');
}

/** Non-empty list of strings, or null. */
function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((entry): entry is string => typeof entry === 'string')) return null;
  return value;
}

/** Protocol versions from a `server/discover` result (`supportedVersions`). */
function discoverSupportedVersions(result: unknown): string[] | null {
  return isRecord(result) ? stringList(result.supportedVersions) : null;
}

/** Supported versions carried by `UnsupportedProtocolVersionError` data (`supported`). */
function unsupportedErrorSupportedVersions(data: unknown): string[] | null {
  return isRecord(data) ? stringList(data.supported) : null;
}

/**
 * Probe `server/discover` (read-only, no session). A server that does not implement it answers
 * with an HTTP error or a non-modern JSON-RPC error: that is a normal older server, not a
 * doctor error. A modern answer reports the protocol versions the server supports.
 */
async function probeProtocolVersions(
  provider: TokenProvider,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<DoctorCheck> {
  try {
    const response = await authorizedFetch(
      provider,
      '/mcp',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
          'mcp-method': 'server/discover',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'curio-doctor-discover',
          method: 'server/discover',
          params: {
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
              [CLIENT_INFO_META_KEY]: { name: 'curio-doctor', version: CLIENT_VERSION },
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      fetchFn,
    );
    const envelope = await readRpcEnvelope(response);
    const status = response.status;
    if (response.ok) {
      const supported = discoverSupportedVersions(envelope?.result);
      if (supported !== null) {
        return { name: 'protocol', level: 'ok', detail: `Server supports MCP protocol versions: ${supported.join(', ')}.` };
      }
      return { name: 'protocol', level: 'ok', detail: 'Server answered server/discover without a supportedVersions list (older server).' };
    }
    const unsupported =
      envelope?.error?.code === -32022 ? unsupportedErrorSupportedVersions(envelope.error.data) : null;
    if (unsupported !== null) {
      return {
        name: 'protocol',
        level: 'ok',
        detail: `Server supports MCP protocol versions: ${unsupported.join(', ')} (it does not accept ${MODERN_PROTOCOL_VERSION}).`,
      };
    }
    if (status === 400 || status === 404 || status === 405 || envelope?.error !== undefined) {
      return { name: 'protocol', level: 'ok', detail: 'Older MCP server (server/discover not supported; initialize handshake only).' };
    }
    return { name: 'protocol', level: 'warn', detail: `POST /mcp server/discover returned HTTP ${status}.` };
  } catch (error) {
    // No HTTP answer says nothing about the server's age; the MCP checks report the failure itself.
    return {
      name: 'protocol',
      level: 'warn',
      detail: `Could not determine the supported protocol versions: ${maskForLog(messageOf(error))}.`,
    };
  }
}

async function probeMcpCapabilities(
  provider: TokenProvider,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  let sessionId: string | null = null;
  checks.push(await probeProtocolVersions(provider, fetchFn, timeoutMs));

  try {
    const response = await authorizedFetch(
      provider,
      '/mcp',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'curio-doctor', version: CLIENT_VERSION },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      fetchFn,
    );
    sessionId = response.headers.get('mcp-session-id');
    if (!response.ok) {
      const guidance =
        response.status === 401
          ? ` Run \`curio-mcp login --url ${maskForLog(await provider.getBaseUrl())}\` to sign in again.`
          : '';
      await response.body?.cancel().catch(() => undefined);
      checks.push({
        name: 'mcp',
        level: 'error',
        detail: `POST /mcp initialize returned HTTP ${response.status}.${guidance}`,
      });
      return checks;
    }

    const envelope = await readRpcEnvelope(response);
    if (!envelope?.result) {
      checks.push({ name: 'mcp', level: 'error', detail: 'POST /mcp initialize returned no JSON-RPC result.' });
      return checks;
    }
    const serverInfo = (envelope.result.serverInfo ?? {}) as { name?: unknown; version?: unknown };
    const name = typeof serverInfo.name === 'string' ? serverInfo.name : 'unknown';
    const version = typeof serverInfo.version === 'string' ? serverInfo.version : 'unknown';
    checks.push({
      name: 'mcp',
      level: 'ok',
      detail: `MCP ${name} ${version} initialized; capabilities: ${describeCapabilities(
        envelope.result.capabilities as Record<string, unknown> | undefined,
      )}`,
    });

    const toolHeaders: Record<string, string> = { ...headers };
    if (sessionId) toolHeaders['mcp-session-id'] = sessionId;
    const toolsResponse = await authorizedFetch(
      provider,
      '/mcp',
      {
        method: 'POST',
        headers: toolHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      fetchFn,
    );
    if (!toolsResponse.ok) {
      await toolsResponse.body?.cancel().catch(() => undefined);
      checks.push({
        name: 'tools',
        level: 'error',
        detail: `POST /mcp tools/list returned HTTP ${toolsResponse.status}.`,
      });
      return checks;
    }
    const toolsEnvelope = await readRpcEnvelope(toolsResponse);
    const tools = toolsEnvelope?.result?.tools;
    if (!Array.isArray(tools)) {
      checks.push({ name: 'tools', level: 'warn', detail: 'POST /mcp tools/list returned no tool array.' });
      return checks;
    }
    checks.push({
      name: 'tools',
      level: tools.length > 0 ? 'ok' : 'warn',
      detail:
        tools.length > 0
          ? `${tools.length} MCP tool${tools.length === 1 ? '' : 's'} visible to this credential (scope-filtered).`
          : 'No MCP tools are visible; this credential may be missing curio:* scopes.',
    });
  } catch (error) {
    checks.push({ name: 'mcp', level: 'error', detail: `MCP probe failed: ${maskForLog(messageOf(error))}` });
  } finally {
    if (sessionId) {
      // Close the read-only MCP session; a failed DELETE never fails the doctor run.
      const cleanup = await authorizedFetch(
        provider,
        '/mcp',
        {
          method: 'DELETE',
          headers: { accept: 'application/json', 'mcp-session-id': sessionId },
          signal: AbortSignal.timeout(timeoutMs),
        },
        fetchFn,
      ).catch(() => null);
      await cleanup?.body?.cancel().catch(() => undefined);
    }
  }
  return checks;
}

interface MeResponse {
  authenticated?: boolean;
  user?: { email?: string };
  token?: { scopes?: string[] } | null;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<number> {
  const writeOut = options.writeOut ?? ((text: string) => process.stdout.write(text));
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const checks: DoctorCheck[] = [];

  let provider: TokenProvider | null = null;
  let baseUrl = '';
  try {
    provider = await createTokenProvider({
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      fetchFn,
    });
    baseUrl = await provider.getBaseUrl();
    let detail =
      provider.mode === 'static'
        ? `Using CURIO_TOKEN for ${baseUrl}`
        : `Using saved OAuth 2.1 credentials for ${baseUrl}`;
    if (provider.mode === 'oauth') {
      const stored = await readCredentials();
      if (stored) {
        const remainingMs = stored.expires_at - Date.now();
        detail +=
          remainingMs > 0
            ? `; access token expires in ${Math.max(1, Math.round(remainingMs / 60_000))} min (refreshes automatically)`
            : '; access token expired (refreshes automatically before the next request)';
      }
    }
    checks.push({ name: 'credentials', level: 'ok', detail });
  } catch (error) {
    checks.push({ name: 'credentials', level: 'error', detail: maskForLog(messageOf(error)) });
  }

  if (provider) {
    try {
      const probe = await safeFetch(
        baseUrl,
        '/api/v1/me',
        { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) },
        fetchFn,
      );
      await probe.body?.cancel().catch(() => undefined);
      checks.push(
        probe.status >= 500
          ? {
              name: 'reachability',
              level: 'error',
              detail: `Curio at ${baseUrl} answered HTTP ${probe.status}.`,
            }
          : {
              name: 'reachability',
              level: 'ok',
              detail: `Curio at ${baseUrl} is reachable (HTTP ${probe.status}).`,
            },
      );
    } catch (error) {
      checks.push({ name: 'reachability', level: 'error', detail: maskForLog(messageOf(error)) });
    }

    let me: MeResponse | null = null;
    try {
      const meResponse = await authorizedFetch(
        provider,
        '/api/v1/me',
        { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) },
        fetchFn,
      );
      if (meResponse.ok) {
        const body = (await meResponse.json()) as MeResponse;
        me = body;
        if (body.authenticated && body.user?.email) {
          checks.push({ name: 'auth', level: 'ok', detail: `Authenticated as ${body.user.email}` });
        } else {
          checks.push({ name: 'auth', level: 'error', detail: 'Credential is not authenticated.' });
        }
      } else {
        await meResponse.body?.cancel().catch(() => undefined);
        const guidance =
          meResponse.status === 401
            ? provider.mode === 'oauth'
              ? ` Run \`curio-mcp login --url ${baseUrl}\` to sign in again.`
              : ' Check CURIO_TOKEN and that it has not been revoked.'
            : '';
        checks.push({
          name: 'auth',
          level: 'error',
          detail: `GET /api/v1/me returned HTTP ${meResponse.status}.${guidance}`,
        });
      }
    } catch (error) {
      checks.push({ name: 'auth', level: 'error', detail: maskForLog(messageOf(error)) });
    }

    if (me?.authenticated) {
      const scopes = me.token?.scopes ?? (await readCredentials())?.scopes ?? [];
      if (scopes.length === 0) {
        checks.push({
          name: 'scopes',
          level: 'warn',
          detail: 'The server did not report credential scopes; cannot confirm curio:* access.',
        });
      } else {
        const missing = RECOMMENDED_SCOPES.filter((scope) => !scopes.includes(scope));
        checks.push(
          missing.length > 0
            ? {
                name: 'scopes',
                level: 'warn',
                detail: `Missing recommended scopes: ${missing.join(', ')} (have: ${scopes.join(' ')}).`,
              }
            : { name: 'scopes', level: 'ok', detail: `Scopes include ${RECOMMENDED_SCOPES.join(', ')}.` },
        );
      }
    }

    if (options.probeMcp !== false && me?.authenticated) {
      checks.push(...(await probeMcpCapabilities(provider, fetchFn, timeoutMs)));
    }
  }

  const healthy = !checks.some((check) => check.level === 'error');
  const sanitized = checks.map((check) => ({ ...check, detail: maskForLog(check.detail) }));
  if (options.json === true) {
    writeOut(`${JSON.stringify({ ok: healthy, checks: sanitized }, null, 2)}\n`);
  } else {
    for (const check of sanitized) {
      const badge = check.level === 'ok' ? '[ok]  ' : check.level === 'warn' ? '[warn]' : '[FAIL]';
      writeOut(`${badge} ${check.name}: ${check.detail}\n`);
    }
  }
  return healthy ? 0 : 1;
}
