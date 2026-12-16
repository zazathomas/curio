/**
 * Phase 2 release test: the same two-agent workflow over both MCP transports.
 *
 * Agent A (owner) creates a multi-file artifact and subscribes to it. Agent B, a granted
 * contributor, inspects exactly one bundle file through the bounded read, stages a proposal
 * against that file, and a human owner merges it in the browser path. The merge itself
 * reaches both agents' resource subscriptions. A rebases from the stale parent (the 409
 * carries the diff), publishes the follow-up, and then revokes B. After the revoke B's read
 * fails with the uniform denial, its subscription cannot be re-established, and a later
 * publish reaches A but never B.
 *
 * The harness supplies both peers (`HttpParityClient` and the spawned `StdioParityClient`)
 * and the real server; this file only adds the second credential and the browser-side merge.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';
import type { JsonRpcMessage } from '../src/transport.js';
import {
  delay,
  HttpParityClient,
  startParityServer,
  StdioParityClient,
  type ParityClient,
  type ParityServer,
} from './transport-harness.js';

const OWNER_EMAIL = 'parity@example.com';

interface ReleaseClient extends ParityClient {
  /** Count every artifact subscription notification received so far (not just the next). */
  notificationCount: (uri: string) => number;
}

function countResourceNotifications(messages: JsonRpcMessage[], uri: string): number {
  return messages.filter(
    (message) =>
      message.method === 'notifications/resources/updated' &&
      (message.params as { uri?: string } | undefined)?.uri === uri,
  ).length;
}

class ReleaseHttpClient extends HttpParityClient implements ReleaseClient {
  notificationCount(uri: string): number {
    return countResourceNotifications(this.inbox.all(), uri);
  }
}

class ReleaseStdioClient extends StdioParityClient implements ReleaseClient {
  notificationCount(uri: string): number {
    return countResourceNotifications(this.inbox.all(), uri);
  }
}

/**
 * The parity clients read their credential from the server descriptor. Agent B is a second
 * principal on the same endpoint, so it gets the same descriptor with its own token.
 */
function asAgent(server: ParityServer, token: string): ParityServer {
  return { ...server, token };
}

interface ToolResult {
  isError: boolean;
  data: Record<string, unknown>;
  text: string;
}

async function callTool(client: ParityClient, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await client.request('tools/call', { name, arguments: args });
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
  const result = response.result as
    | { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text: string }[] }
    | undefined;
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? {},
    text: result?.content?.[0]?.text ?? '',
  };
}

function readView(result: ToolResult): Record<string, unknown> {
  return (result.data.read ?? {}) as Record<string, unknown>;
}

interface AgentCredential {
  userId: string;
  email: string;
  token: string;
}

/** Provision a second agent principal, mirroring `apps/server/test/support.ts`. */
async function provisionAgent(
  server: ParityServer,
  email: string,
  scopes: string[],
  name: string,
): Promise<AgentCredential> {
  const user = await server.curio.deps.auth.provisionUser(email);
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8)
    .padEnd(8, '0');
  const token = `curio_${id}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId: user.id,
    kind: 'static',
    name,
    prefix: id,
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await server.curio.deps.repo.insertToken(record);
  return { userId: user.id, email: user.email, token };
}

/** Make the second agent an already-accepted contributor (the state after a share accepted). */
async function grantContributor(server: ParityServer, slug: string, email: string): Promise<void> {
  const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
  if (!artifact) throw new Error(`Artifact "${slug}" does not exist.`);
  const now = Date.now();
  await server.curio.deps.repo.upsertGrant({
    id: crypto.randomUUID(),
    artifactId: artifact.id,
    folderId: null,
    principalKind: 'email',
    principal: email,
    role: 'contributor',
    status: 'active',
    invitedBy: null,
    invitedAt: now,
    acceptedAt: now,
    expiresAt: null,
  });
}

/** Sign in the human owner exactly like the browser (the harness keeps its cookie private). */
async function signInHuman(server: ParityServer, email: string): Promise<string> {
  const login = await fetch(`${server.baseUrl}/auth/local-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(server.curio.deps.config.baseUrl).origin },
    body: JSON.stringify({ email }),
  });
  const text = await login.text();
  if (login.status !== 200) throw new Error(`Human sign-in failed (HTTP ${login.status}): ${text.slice(0, 300)}`);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  if (!cookie) throw new Error('Human sign-in did not set a session cookie.');
  return cookie;
}

/** Approve through the same service the browser uses (role checks, re-scan, audit, publish). */
async function mergeProposalAsHuman(
  server: ParityServer,
  cookie: string,
  slug: string,
  proposalId: string,
): Promise<{ version: number }> {
  const response = await fetch(`${server.baseUrl}/api/v1/artifacts/${slug}/proposals/${proposalId}/merge`, {
    method: 'POST',
    headers: {
      cookie,
      origin: new URL(server.curio.deps.config.baseUrl).origin,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`Human merge failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as { version: number };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await delay(20);
  }
}

async function waitForNotifications(
  client: ReleaseClient,
  uri: string,
  minimum: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (client.notificationCount(uri) >= minimum) return;
    await delay(25);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${minimum} notification(s) for ${uri}; observed ${client.notificationCount(uri)}.`,
  );
}

function okTool(result: ToolResult, label: string): ToolResult {
  expect(result.isError, `${label}: ${JSON.stringify(result.data)}`).toBe(false);
  return result;
}

interface ReleaseSuiteOptions {
  label: string;
  owner: new (server: ParityServer) => ReleaseClient;
  collaborator: new (server: ParityServer) => ReleaseClient;
}

function defineReleaseSuite(options: ReleaseSuiteOptions): void {
  describe(`Phase 2 two-agent release — ${options.label}`, () => {
    let server: ParityServer;
    let clients: ReleaseClient[] = [];

    const connect = async (token?: string): Promise<ReleaseClient> => {
      const client = token === undefined ? new options.owner(server) : new options.collaborator(asAgent(server, token));
      await client.connect();
      clients.push(client);
      return client;
    };

    beforeAll(async () => {
      server = await startParityServer();
    });

    afterEach(async () => {
      for (const client of clients) await client.close();
      clients = [];
    });

    afterAll(async () => {
      await server?.close();
    });

    it('hands off a proposal, recovers from a stale parent, and isolates a revoked peer', async () => {
      // Agent A owns the artifact and listens for updates.
      const agentA = await connect();
      const title = `Release handoff ${options.label}`;
      const files = {
        'index.html': '<!doctype html>\n<html><body><main id="app"></main></body></html>',
        'app.js': 'export const message = "v1";\n',
      };
      const created = okTool(
        await callTool(agentA, 'curio_create', { title, type: 'text/html', files }),
        'create artifact',
      );
      const slug = String(created.data.slug);
      const artifactRow = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(artifactRow).toBeTruthy();
      const uri = `curio://${slug}`;
      const subscribed = await agentA.request('resources/subscribe', { uri });
      expect(subscribed.error, JSON.stringify(subscribed.error)).toBeUndefined();

      // Agent B joins as an accepted contributor with its own credential and transport peer.
      const proposer = await provisionAgent(
        server,
        'release-proposer@example.com',
        ['curio:read', 'curio:write'],
        'release-proposer',
      );
      await grantContributor(server, slug, proposer.email);
      const agentB = await connect(proposer.token);
      const bSubscribed = await agentB.request('resources/subscribe', { uri });
      expect(bSubscribed.error, JSON.stringify(bSubscribed.error)).toBeUndefined();

      // B inspects exactly one file: the bounded read never transfers the rest of the bundle.
      const inspected = okTool(
        await callTool(agentB, 'curio_get', { artifact: slug, file: 'app.js' }),
        'bounded file read',
      );
      const inspectedRead = readView(inspected);
      expect(inspectedRead).toMatchObject({ mode: 'file', version: 1, file: 'app.js' });
      expect(String(inspectedRead.source)).toContain('"v1"');
      expect(inspected.text.startsWith('<untrusted_artifact_source>')).toBe(true);
      expect(inspected.text).not.toContain('main id="app"');

      // B stages a narrow change against that file; nothing is published yet.
      const staged = okTool(
        await callTool(agentB, 'curio_propose', {
          artifact: slug,
          base_version: 1,
          title: 'Tighten the message',
          patches: [{ file: 'app.js', search: '"v1"', replace: '"v2 from B"' }],
        }),
        'stage proposal',
      );
      expect(staged.text.startsWith('<untrusted_proposal_created>')).toBe(true);
      const proposalId = String(staged.data.proposal_id);
      expect(staged.data.base_version).toBe(1);

      // The human owner approves in the browser path, which publishes v2. The merge itself
      // must notify both authorized subscribers, with no synthetic comment standing in for
      // the version update.
      const cookie = await signInHuman(server, OWNER_EMAIL);
      const merged = await mergeProposalAsHuman(server, cookie, slug, proposalId);
      expect(merged.version).toBe(2);
      await waitForNotifications(agentA, uri, 1);
      // B saw the update while it still had access, which makes the later silence meaningful.
      await waitForNotifications(agentB, uri, 1);
      expect(agentA.notificationCount(uri)).toBe(1);
      expect(agentB.notificationCount(uri)).toBe(1);

      const afterMerge = okTool(
        await callTool(agentA, 'curio_get', { artifact: slug, file: 'app.js' }),
        'read merged version',
      );
      const mergedRead = readView(afterMerge);
      expect(mergedRead).toMatchObject({ mode: 'file', version: 2 });
      expect(String(mergedRead.source)).toContain('"v2 from B"');

      // A's first patch still assumes v1: the service refuses it with the intervening diff.
      const stale = await callTool(agentA, 'curio_patch', {
        artifact: slug,
        parent_version: 1,
        patches: [{ file: 'app.js', search: '"v2 from B"', replace: '"v3 from A"' }],
      });
      expect(stale.isError).toBe(true);
      expect(stale.data).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });
      expect(String(stale.data.diff)).toContain('"v2 from B"');

      // Rebased on v2, the same change publishes v3.
      const published = okTool(
        await callTool(agentA, 'curio_patch', {
          artifact: slug,
          parent_version: 2,
          patches: [{ file: 'app.js', search: '"v2 from B"', replace: '"v3 from A"' }],
        }),
        'publish rebased patch',
      );
      expect(published.data.version).toBe(3);

      // Drain v3 on both peers before revoking, so nothing from the pre-revocation publish
      // can arrive after B's live subscription is torn down.
      await waitForNotifications(agentA, uri, 2);
      await waitForNotifications(agentB, uri, 2);
      expect(agentA.notificationCount(uri)).toBe(2);
      expect(agentB.notificationCount(uri)).toBe(2);

      // Revoking B ends its reads and tears down its live subscription.
      const revoked = okTool(
        await callTool(agentA, 'curio_revoke', { artifact: slug, emails: [proposer.email] }),
        'revoke contributor',
      );
      expect((revoked.data.results as { status: string }[])[0]?.status).toBe('revoked');

      const bNotifications = agentB.notificationCount(uri);
      // Wait until the revoked subscriber is actually torn down server-side; only then is the
      // follow-up publish guaranteed to target A alone, with no fixed settle sleep.
      await waitFor(
        () => server.curio.deps.broker.count(artifactRow!.id) === 1,
        'revoked subscriber teardown',
      );
      const denied = await callTool(agentB, 'curio_get', { artifact: slug, file: 'app.js' });
      expect(denied.isError).toBe(true);
      expect(denied.data.error).toBe('access_denied');
      expect(denied.text).not.toContain(title);
      expect(denied.text).not.toContain('v3 from A');

      // A revoked subscription cannot be re-established, so no later update can reach B.
      const resubscribe = await agentB.request('resources/subscribe', { uri });
      expect(resubscribe.error).toBeDefined();

      // With B revoked, A publishes v4: only A's still-authorized subscription hears about it.
      const followUp = okTool(
        await callTool(agentA, 'curio_patch', {
          artifact: slug,
          parent_version: 3,
          patches: [{ file: 'app.js', search: '"v3 from A"', replace: '"v4 from A"' }],
        }),
        'publish after revoke',
      );
      expect(followUp.data.version).toBe(4);
      await waitForNotifications(agentA, uri, 3);
      expect(agentA.notificationCount(uri)).toBe(3);
      expect(agentB.notificationCount(uri)).toBe(bNotifications);

      const stillRead = okTool(
        await callTool(agentA, 'curio_get', { artifact: slug, file: 'app.js' }),
        'owner read after revoke',
      );
      expect(String(readView(stillRead).source)).toContain('"v4 from A"');

      // The handoff left one merged proposal and additive versions; B's grant is revoked.
      expect(await server.curio.deps.repo.findProposal(proposalId)).toMatchObject({
        status: 'merged',
        mergedVersion: 2,
      });
      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(artifact?.currentVersion).toBe(4);
      expect(await server.curio.deps.repo.findGrant(artifact!.id, proposer.email)).toMatchObject({
        status: 'revoked',
      });
    });
  });
}

const transports = { HTTP: ReleaseHttpClient, stdio: ReleaseStdioClient };
for (const [a, owner] of Object.entries(transports)) {
  for (const [b, collaborator] of Object.entries(transports)) {
    defineReleaseSuite({ label: a + ' → ' + b, owner, collaborator });
  }
}
