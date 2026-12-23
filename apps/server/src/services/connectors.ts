/**
 * View-time MCP connectors (RT-7).
 *
 * An artifact may only call connector tools it declares in `connector_tools`
 * (`"<connector>/<tool>"`), and only tools an operator enabled on that connector. Every
 * call runs server-side as the viewing user, after the parent bridge has collected
 * per-action consent, and audit rows record the connector + tool name only.
 */

import { SignJWT } from 'jose';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Connector } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { CURIO_VERSION } from '../version.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { ServiceError, accessDenied, authenticationRequired, capabilityBlocked, invalidRequest, notFound } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';
import type { WorkLaneGate } from './workLimits.js';

export interface ConnectorServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  /** Injectable fetch so tests can run a mock upstream MCP server. */
  fetchImpl?: typeof fetch;
  /** Admission gate for view-time calls; wired at composition with the shared limits. */
  gate?: WorkLaneGate | undefined;
}

export interface ConnectorInput {
  name: string;
  url: string;
  auth_kind: Connector['authKind'];
  auth_secret_ref?: string | null;
  allowed_tools: string[];
  enabled?: boolean;
}

export interface ConnectorView {
  id: string;
  name: string;
  url: string;
  auth_kind: Connector['authKind'];
  auth_secret_ref: string | null;
  allowed_tools: string[];
  enabled: boolean;
  created_at: number;
  updated_at: number;
  /** Whether the referenced secret env var is present (the value is never returned). */
  secret_configured: boolean;
}

const MCP_PROTOCOL_VERSION = '2025-06-18';
const CONNECTOR_TIMEOUT_MS = 20_000;
/** Hard ceiling for one connector response body; the connector never gets to retain unbounded bytes. */
export const MAX_CONNECTOR_RESPONSE_BYTES = 1024 * 1024;

function view(connector: Connector): ConnectorView {
  return {
    id: connector.id,
    name: connector.name,
    url: connector.url,
    auth_kind: connector.authKind,
    auth_secret_ref: connector.authSecretRef,
    allowed_tools: connector.allowedTools,
    enabled: connector.enabled,
    created_at: connector.createdAt,
    updated_at: connector.updatedAt,
    secret_configured: connector.authSecretRef
      ? Boolean(process.env[connector.authSecretRef])
      : connector.authKind === 'none',
  };
}

/** Split `"<connector>/<tool>"`; null when the reference is malformed. */
export function splitToolRef(ref: string): { connector: string; tool: string } | null {
  const separator = ref.indexOf('/');
  if (separator <= 0 || separator === ref.length - 1) return null;
  return { connector: ref.slice(0, separator), tool: ref.slice(separator + 1) };
}

/** Minimal MCP Streamable HTTP client: one JSON-RPC call, JSON or SSE responses. */
export async function mcpCall(
  fetchImpl: typeof fetch,
  url: string,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  sessionId: string | null,
  onBytes?: (total: number) => void,
): Promise<{ result: unknown; sessionId: string | null }> {
  const id = Math.floor(Math.random() * 1_000_000) + 1;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
  });
  const nextSession = response.headers.get('mcp-session-id') ?? sessionId;
  if (!response.ok) {
    throw new ServiceError(
      502,
      'connector_unavailable',
      `The connector at ${new URL(url).origin} returned HTTP ${response.status} for ${method}.`,
      { status: response.status },
    );
  }
  const text = await readBoundedResponse(response, method, onBytes);
  const payload = parseRpcPayload(text);
  if (!payload) {
    throw new ServiceError(502, 'connector_protocol_error', `The connector returned an unreadable ${method} response.`);
  }
  if (payload.error) {
    throw new ServiceError(
      502,
      'connector_protocol_error',
      `The connector rejected ${method}: ${payload.error.message ?? 'unknown error'}.`,
    );
  }
  return { result: payload.result, sessionId: nextSession };
}

/** Read at most `MAX_CONNECTOR_RESPONSE_BYTES`; a larger body is cancelled, never buffered. */
async function readBoundedResponse(
  response: Response,
  method: string,
  onBytes?: (total: number) => void,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_CONNECTOR_RESPONSE_BYTES) {
        throw new ServiceError(
          502,
          'connector_response_too_large',
          `The connector response to ${method} exceeded the ${MAX_CONNECTOR_RESPONSE_BYTES}-byte limit (observed ${total} bytes). Use a tool that pages or filters its results, or ask the operator to check the connector.`,
          { method, limit: MAX_CONNECTOR_RESPONSE_BYTES, observed: total, retry_after: 5 },
        );
      }
      onBytes?.(total);
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseRpcPayload(text: string): { result?: unknown; error?: { message?: string } } | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as { result?: unknown; error?: { message?: string } };
    } catch {
      return null;
    }
  }
  // text/event-stream: the JSON-RPC response is the last `data:` frame.
  let last: { result?: unknown; error?: { message?: string } } | null = null;
  for (const frame of trimmed.split('\n\n')) {
    for (const line of frame.split('\n')) {
      const candidate = line.trim();
      if (!candidate.startsWith('data:')) continue;
      const body = candidate.slice('data:'.length).trim();
      if (body.length === 0 || body === '[DONE]') continue;
      try {
        last = JSON.parse(body) as { result?: unknown; error?: { message?: string } };
      } catch {
        /* ignore keepalive noise */
      }
    }
  }
  return last;
}

/** Open a connector session (`initialize` + `notifications/initialized`). */
async function openSession(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<{ sessionId: string | null; serverName: string | null }> {
  const init = await mcpCall(
    fetchImpl,
    url,
    'initialize',
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'curio', version: CURIO_VERSION },
    },
    headers,
    null,
  );
  const result = init.result as { serverInfo?: { name?: unknown } } | undefined;
  // The initialized notification is fire-and-forget; a transport that rejects it still
  // accepts tools/list, so failures here are not fatal.
  try {
    await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(init.sessionId ? { 'mcp-session-id': init.sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
    });
  } catch {
    /* ignore */
  }
  return {
    sessionId: init.sessionId,
    serverName: typeof result?.serverInfo?.name === 'string' ? result.serverInfo.name : null,
  };
}

export class ConnectorService {
  constructor(private readonly deps: ConnectorServiceDeps) {}

  /* --------------------------- operator CRUD --------------------------- */

  async list(): Promise<ConnectorView[]> {
    const connectors = await this.deps.repo.listConnectors();
    return connectors.map(view);
  }

  async create(input: ConnectorInput): Promise<ConnectorView> {
    const existing = await this.deps.repo.findConnectorByName(input.name);
    if (existing) {
      throw new ServiceError(409, 'connector_exists', `A connector named "${input.name}" already exists.`);
    }
    const now = Date.now();
    const connector: Connector = {
      id: uuid(),
      name: input.name,
      url: input.url,
      authKind: input.auth_kind,
      authSecretRef: input.auth_secret_ref ?? null,
      allowedTools: input.allowed_tools,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.repo.insertConnector(connector);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      action: 'connector.created',
      details: { connector: connector.name, allowed_tools: connector.allowedTools.length },
    });
    return view(connector);
  }

  async update(id: string, input: Partial<ConnectorInput>): Promise<ConnectorView> {
    const current = await this.deps.repo.findConnectorById(id);
    if (!current) throw notFound('Connector not found.');
    const updated = await this.deps.repo.updateConnector(
      id,
      {
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.auth_kind !== undefined ? { authKind: input.auth_kind } : {}),
        ...(input.auth_secret_ref !== undefined ? { authSecretRef: input.auth_secret_ref } : {}),
        ...(input.allowed_tools !== undefined ? { allowedTools: input.allowed_tools } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
      Date.now(),
    );
    if (!updated) throw notFound('Connector not found.');
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'human',
      action: 'connector.updated',
      details: { connector: updated.name, enabled: updated.enabled },
    });
    return view(updated);
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const current = await this.deps.repo.findConnectorById(id);
    if (!current) throw notFound('Connector not found.');
    await this.deps.repo.deleteConnector(id);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'human',
      action: 'connector.deleted',
      details: { connector: current.name },
    });
    return { deleted: true };
  }

  /** Discovery probe: returns the tool names the connector currently advertises. */
  async probe(id: string): Promise<{ tools: string[]; server: string | null }> {
    const connector = await this.deps.repo.findConnectorById(id);
    if (!connector) throw notFound('Connector not found.');
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const headers = await this.authHeaders(connector, null);
    const session = await openSession(fetchImpl, connector.url, headers);
    const listed = await mcpCall(fetchImpl, connector.url, 'tools/list', {}, headers, session.sessionId);
    const result = listed.result as { tools?: { name?: unknown }[] } | undefined;
    const tools = (result?.tools ?? [])
      .map((tool) => (typeof tool.name === 'string' ? tool.name : null))
      .filter((name): name is string => name !== null);
    return { tools, server: session.serverName };
  }

  /* --------------------------- publish-time ---------------------------- */

  /**
   * RT-7: every declared `"<connector>/<tool>"` must exist on an enabled connector and be
   * in that connector's `allowed_tools`. Failures list what is actually available.
   */
  async validateDeclaredTools(tools: string[]): Promise<void> {
    const connectors = await this.deps.repo.listConnectors();
    const byName = new Map(connectors.map((connector) => [connector.name, connector]));
    const available: string[] = [];
    for (const connector of connectors) {
      if (!connector.enabled) continue;
      for (const tool of connector.allowedTools) available.push(`${connector.name}/${tool}`);
    }
    for (const ref of tools) {
      const parts = splitToolRef(ref);
      if (!parts) {
        throw new ServiceError(
          422,
          'connector_tool_invalid',
          `"${ref}" is not a valid connector tool reference. Use "<connector>/<tool>", e.g. "github/search_issues".`,
          { tool: ref },
        );
      }
      const connector = byName.get(parts.connector);
      if (!connector) {
        throw new ServiceError(
          422,
          'connector_not_found',
          `Connector "${parts.connector}" is not configured on this deployment. Configured connectors: ${
            connectors.map((entry) => entry.name).join(', ') || '(none)'
          }.`,
          { connector: parts.connector, configured: connectors.map((entry) => entry.name), available },
        );
      }
      if (!connector.enabled) {
        throw new ServiceError(
          422,
          'connector_disabled',
          `Connector "${connector.name}" is disabled by the operator, so "${ref}" cannot be published.`,
          { connector: connector.name, tool: parts.tool, available },
        );
      }
      if (!connector.allowedTools.includes(parts.tool)) {
        throw new ServiceError(
          422,
          'connector_tool_not_allowed',
          `Connector "${connector.name}" does not allow the tool "${parts.tool}". Allowed tools on this connector: ${
            connector.allowedTools.join(', ') || '(none)'
          }.`,
          { connector: connector.name, tool: parts.tool, available: connector.allowedTools.map((tool) => `${connector.name}/${tool}`) },
        );
      }
    }
  }

  /* ------------------------- read-only verification -------------------- */

  /**
   * M28: a refresh schedule may only target a tool the connector itself advertises as
   * read-only (`readOnlyHint: true`). Tools without the annotation are treated as
   * destructive — "no annotation" is not proof of safety.
   */
  async isReadOnlyTool(toolRef: string): Promise<{ readOnly: boolean; reason?: string }> {
    const parts = splitToolRef(toolRef);
    if (!parts) return { readOnly: false, reason: `"${toolRef}" is not a valid "<connector>/<tool>" reference.` };
    const connector = await this.deps.repo.findConnectorByName(parts.connector);
    if (!connector) {
      return { readOnly: false, reason: `Connector "${parts.connector}" is not configured on this deployment.` };
    }
    if (!connector.enabled) {
      return { readOnly: false, reason: `Connector "${connector.name}" is disabled by the operator.` };
    }
    if (!connector.allowedTools.includes(parts.tool)) {
      return {
        readOnly: false,
        reason: `Connector "${connector.name}" does not allow "${parts.tool}". Allowed: ${connector.allowedTools.join(', ') || '(none)'}.`,
      };
    }
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    let listed: unknown;
    try {
      const headers = await this.authHeaders(connector, null);
      const session = await openSession(fetchImpl, connector.url, headers);
      listed = (await mcpCall(fetchImpl, connector.url, 'tools/list', {}, headers, session.sessionId)).result;
    } catch (error) {
      return {
        readOnly: false,
        reason: `Could not verify "${toolRef}" as read-only because connector "${connector.name}" did not answer: ${(error as Error).message}`,
      };
    }
    const tools = (listed as { tools?: { name?: unknown; annotations?: { readOnlyHint?: unknown } }[] } | undefined)?.tools ?? [];
    const tool = tools.find((entry) => entry.name === parts.tool);
    if (!tool) {
      return { readOnly: false, reason: `Connector "${connector.name}" no longer advertises "${parts.tool}".` };
    }
    if (tool.annotations?.readOnlyHint !== true) {
      return {
        readOnly: false,
        reason: `Connector "${connector.name}" does not declare "${parts.tool}" as read-only (readOnlyHint must be true); a refresh schedule never writes through a mutating tool.`,
      };
    }
    return { readOnly: true };
  }

  /* ----------------------------- view-time ----------------------------- */

  /** Execute one declared connector tool as the viewing user (RT-7). */
  async callTool(
    actor: Actor,
    slug: string,
    toolRef: string,
    args: Record<string, unknown>,
  ): Promise<{ connector: string; tool: string; result: unknown }> {
    // Admit before the live checks so a call that waited for a slot re-reads the viewer's
    // current grant, capability and connector state before any upstream work starts.
    const lease = this.deps.gate ? await this.deps.gate.acquire() : null;
    let succeeded = false;
    try {
    const policy = await this.deps.policy.get();
    if (!policy.CAP_CONNECTORS) {
      throw capabilityBlocked('connectors', 'CAP_CONNECTORS is disabled by operator policy.');
    }
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (access.anonymous || !actor.userId) {
      throw authenticationRequired('Connector calls require a signed-in viewer; public-link visitors cannot use them.');
    }
    const artifact = access.artifact;
    if (!artifact.capabilities.includes('connectors')) {
      throw capabilityBlocked('connectors', 'This artifact does not declare the "connectors" capability.');
    }
    const version = await loadVersion(this.deps.repo, artifact, artifact.currentVersion);
    if (!version.capabilities.includes('connectors')) {
      throw capabilityBlocked('connectors', 'The current version does not declare the "connectors" capability.');
    }
    if (!artifact.connectorTools.includes(toolRef)) {
      throw new ServiceError(
        403,
        'connector_tool_undeclared',
        `"${toolRef}" is not declared by this artifact. Declared tools: ${artifact.connectorTools.join(', ') || '(none)'}.`,
        { tool: toolRef, declared: artifact.connectorTools },
      );
    }
    const parts = splitToolRef(toolRef);
    if (!parts) throw invalidRequest(`"${toolRef}" is not a valid connector tool reference.`);
    const connector = await this.deps.repo.findConnectorByName(parts.connector);
    if (!connector || !connector.enabled) {
      throw new ServiceError(
        403,
        'connector_unavailable',
        `Connector "${parts.connector}" is not available on this deployment.`,
      );
    }
    if (!connector.allowedTools.includes(parts.tool)) {
      throw new ServiceError(
        403,
        'connector_tool_not_allowed',
        `Connector "${connector.name}" does not allow the tool "${parts.tool}".`,
      );
    }

    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const headers = await this.authHeaders(connector, actor);
    const started = Date.now();
    let ok = true;
    try {
      const session = await openSession(fetchImpl, connector.url, headers);
      const response = await mcpCall(
        fetchImpl,
        connector.url,
        'tools/call',
        { name: parts.tool, arguments: args },
        headers,
        session.sessionId,
        (bytes) => lease?.retain(bytes),
      );
      const result = response.result as { content?: unknown; structuredContent?: unknown; isError?: unknown } | undefined;
      if (result?.isError === true) {
        throw new ServiceError(
          502,
          'connector_tool_error',
          `Connector "${connector.name}" reported an error for "${parts.tool}". Nothing was retried.`,
        );
      }
      succeeded = true;
      return {
        connector: connector.name,
        tool: parts.tool,
        result: result?.structuredContent ?? result?.content ?? null,
      };
    } catch (error) {
      ok = false;
      throw error;
    } finally {
      // Audit the connector + tool only: arguments and responses may hold sensitive data.
      try {
        await recordAudit(this.deps.repo, {
          ts: Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'connector.call',
          artifactId: artifact.id,
          ip: actor.ip,
          userAgent: actor.userAgent,
          sessionId: actor.sessionId,
          details: {
            slug: artifact.slug,
            connector: connector.name,
            tool: parts.tool,
            ok,
            duration_ms: Date.now() - started,
          },
        });
      } finally {
        // The slot and any retained response bytes are released by the outer finally.
      }
    }
    } finally {
      lease?.release(succeeded ? 'completed' : 'failed');
    }
  }

  /** Auth headers for an upstream connector; secrets stay in the environment. */
  private async authHeaders(connector: Connector, actor: Actor | null): Promise<Record<string, string>> {
    if (connector.authKind === 'none') return {};
    if (connector.authKind === 'bearer') {
      const ref = connector.authSecretRef ?? '';
      const secret = ref ? process.env[ref] : undefined;
      if (!secret) {
        throw new ServiceError(
          500,
          'connector_secret_missing',
          `Connector "${connector.name}" references the secret "${ref}" but that environment variable is not set.`,
        );
      }
      return { authorization: `Bearer ${secret}` };
    }
    // forward_user_jwt: a short-lived assertion proves which Curio user is acting.
    if (!actor?.userId) throw accessDenied();
    const assertions = await import('jose');
    const key = new TextEncoder().encode(this.deps.config.sessionSecret);
    const token = await new assertions.SignJWT({ email: actor.email })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(actor.userId)
      .setIssuer(this.deps.config.baseUrl)
      .setAudience(connector.name)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(key);
    return { authorization: `Bearer ${token}` };
  }
}

/** Convenience: mint a forward-user JWT (exported for tests and custom connectors). */
export async function signUserAssertion(
  secret: string,
  input: { subject: string; email: string; issuer: string; audience: string },
): Promise<string> {
  return new SignJWT({ email: input.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(input.subject)
    .setIssuer(input.issuer)
    .setAudience(input.audience)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(new TextEncoder().encode(secret));
}
