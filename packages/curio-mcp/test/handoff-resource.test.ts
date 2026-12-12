/**
 * `curio://{slug}/handoff` over both real transports (Phase 3, item 3.4).
 *
 * Each suite runs the same assertions against Streamable HTTP and the spawned `curio-mcp`
 * stdio connector: the template is discoverable, the fenced metadata handoff is readable
 * with `curio:read`, legacy resource shapes still work, and malformed, missing, unauthorized,
 * scope-limited, revoked-token and revoked-grant reads disclose nothing. The stdio peer is a
 * real child process, not an in-process mock, so the transport bridge is exercised end to end.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';
import type { JsonRpcMessage } from '../src/transport.js';
import {
  HttpParityClient,
  StdioParityClient,
  startParityServer,
  type ParityClient,
  type ParityServer,
} from './transport-harness.js';

interface Credential {
  token: string;
  id: string;
  userId: string;
  email: string;
}

interface ResourceContent {
  uri: string;
  mimeType?: string;
  text: string;
}

type ReadOutcome =
  | { contents: ResourceContent[] }
  | { error: { code?: number; message: string } };

const asAgent = (server: ParityServer, token: string): ParityServer => ({ ...server, token });

async function provisionCredential(
  server: ParityServer,
  email: string,
  scopes: string[],
  options: { artifactScope?: string[]; name?: string } = {},
): Promise<Credential> {
  const user = await server.curio.deps.auth.provisionUser(email);
  const id = crypto.randomUUID();
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id,
    userId: user.id,
    kind: 'static',
    name: options.name ?? 'handoff-resource',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: options.artifactScope ? JSON.stringify(options.artifactScope) : null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await server.curio.deps.repo.insertToken(record);
  return { token, id, userId: user.id, email: user.email };
}

async function revokeCredential(server: ParityServer, credential: Credential): Promise<void> {
  expect(
    await server.curio.deps.repo.revokeToken(credential.userId, credential.id, Date.now()),
  ).toBeTruthy();
}

async function createArtifact(client: ParityClient, title: string, content: string): Promise<string> {
  const response = await client.request('tools/call', {
    name: 'curio_create',
    arguments: { title, type: 'text/markdown', content },
  });
  const result = response.result as
    | { isError?: boolean; structuredContent?: { slug?: string }; content?: { text: string }[] }
    | undefined;
  expect(result?.isError, JSON.stringify(response)).toBeFalsy();
  return String(result?.structuredContent?.slug);
}

async function humanCookie(server: ParityServer, email = 'parity@example.com'): Promise<string> {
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

async function seedReviewWork(
  server: ParityServer,
  cookie: string,
  slug: string,
  marker: string,
): Promise<void> {
  const origin = new URL(server.curio.deps.config.baseUrl).origin;
  const edit = await fetch(`${server.baseUrl}/api/v1/artifacts/${slug}/pending-edits`, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      anchor: { kind: 'markdown_range', quote: 'v1' },
      excerpt: 'v1',
      instruction: `${marker}_INSTRUCTION`,
    }),
  });
  const editText = await edit.text();
  if (edit.status !== 201) throw new Error(`Seeding a pending edit failed (HTTP ${edit.status}): ${editText.slice(0, 300)}`);
  const proposal = await fetch(`${server.baseUrl}/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      base_version: 1,
      title: `${marker}_PROPOSAL`,
      content: `# v2\n\n${marker}_STAGED_PAYLOAD\n`,
    }),
  });
  const proposalText = await proposal.text();
  if (proposal.status !== 201) {
    throw new Error(`Seeding a proposal failed (HTTP ${proposal.status}): ${proposalText.slice(0, 300)}`);
  }
}

async function grantViewer(server: ParityServer, slug: string, email: string): Promise<void> {
  const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
  if (!artifact) throw new Error(`Artifact "${slug}" does not exist.`);
  const now = Date.now();
  await server.curio.deps.repo.upsertGrant({
    id: crypto.randomUUID(),
    artifactId: artifact.id,
    folderId: null,
    principalKind: 'email',
    principal: email,
    role: 'viewer',
    status: 'active',
    invitedBy: null,
    invitedAt: now,
    acceptedAt: now,
    expiresAt: null,
  });
}

/** Normalize a denied read: the stdio bridge reports some failures as error responses. */
async function readResource(client: ParityClient, uri: string): Promise<ReadOutcome> {
  try {
    const response: JsonRpcMessage = await client.request('resources/read', { uri });
    if (response.error !== undefined) {
      return { error: response.error as { code?: number; message: string } };
    }
    return { contents: (response.result as { contents: ResourceContent[] }).contents };
  } catch (error) {
    return { error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

function textOf(outcome: ReadOutcome): string {
  if ('error' in outcome) throw new Error(`Expected a readable handoff, received: ${outcome.error.message}`);
  expect(outcome.contents).toHaveLength(1);
  return outcome.contents[0]?.text ?? '';
}

function deniedMessage(outcome: ReadOutcome): string {
  expect('error' in outcome, 'a denied read must not return resource contents').toBe(true);
  const message = 'error' in outcome ? outcome.error.message : '';
  expect(message).toBeTruthy();
  return message;
}

function expectNoDisclosure(message: string, secrets: string[]): void {
  for (const secret of secrets) expect(message).not.toContain(secret);
}

interface TransportCase {
  label: string;
  createClient: (server: ParityServer, token: string) => ParityClient;
}

const TRANSPORTS: TransportCase[] = [
  { label: 'Streamable HTTP', createClient: (server, token) => new HttpParityClient(asAgent(server, token)) },
  { label: 'stdio connector', createClient: (server, token) => new StdioParityClient(asAgent(server, token)) },
];

for (const transport of TRANSPORTS) {
  describe(`handoff resource over ${transport.label}`, () => {
    let server: ParityServer;
    let clients: ParityClient[] = [];

    const connect = async (token = server.token): Promise<ParityClient> => {
      const client = transport.createClient(server, token);
      await client.connect();
      clients.push(client);
      return client;
    };

    beforeAll(async () => {
      server = await startParityServer();
    });

    afterAll(async () => {
      await server?.close();
    });

    afterEach(async () => {
      for (const client of clients) await client.close();
      clients = [];
    });

    it('discovers and reads the fenced handoff and keeps legacy resource shapes', async () => {
      const owner = await connect();
      const marker = `HANDOFF_${transport.label.replace(/\s+/g, '_').toUpperCase()}`;
      const slug = await createArtifact(owner, `Handoff ${transport.label}`, `# v1\n\n${marker}_SOURCE_BODY\n`);
      await seedReviewWork(server, await humanCookie(server), slug, marker);

      const templates = await owner.request('resources/templates/list');
      const templatesList = (templates.result as { resourceTemplates: { uriTemplate: string }[] })
        .resourceTemplates;
      expect(templatesList.map((template) => template.uriTemplate)).toEqual([
        'curio://{slug}',
        'curio://{slug}/v/{version}',
        'curio://{slug}/files/{path}',
        'curio://{slug}/handoff',
      ]);

      const handoff = await readResource(owner, `curio://${slug}/handoff`);
      const text = textOf(handoff);
      expect(handoff).toMatchObject({
        contents: [
          {
            uri: `curio://${slug}/handoff`,
            mimeType: 'text/plain',
          },
        ],
      });
      expect(text).toContain(`curio handoff: curio://${slug}/handoff`);
      expect(text).toContain('version: 1');
      expect(text).toContain('content_sha256: ');
      expect(text).toContain('manifest: single content');
      expect(text).toContain('<untrusted_artifact_handoff>');
      expect(text.match(/<\/untrusted_artifact_handoff>/g)).toHaveLength(1);
      // Authored review work is fenced but present for a read/write owner credential.
      expect(text).toContain(`${marker}_INSTRUCTION`);
      expect(text).toContain(`${marker}_PROPOSAL`);
      // Source, compiled files and staged payloads never enter the metadata projection.
      expect(text).not.toContain(`${marker}_SOURCE_BODY`);
      expect(text).not.toContain(`${marker}_STAGED_PAYLOAD`);

      // Discovery stays artifact-only; the handoff is a template.
      const list = await owner.request('resources/list');
      const listed = (list.result as { resources: { uri: string }[] }).resources.map(
        (resource) => resource.uri,
      );
      expect(listed).toContain(`curio://${slug}`);
      expect(listed).not.toContain(`curio://${slug}/handoff`);

      // Legacy current and versioned reads keep their exact shape.
      const current = await readResource(owner, `curio://${slug}`);
      expect(current).toMatchObject({ contents: [{ uri: `curio://${slug}` }] });
      expect(textOf(current)).toContain(`${marker}_SOURCE_BODY`);
      const versioned = await readResource(owner, `curio://${slug}/v/1`);
      expect(versioned).toMatchObject({ contents: [{ uri: `curio://${slug}/v/1` }] });
    });

    it('denies malformed, missing, unauthorized, scoped and revoked reads without disclosure', async () => {
      const owner = await connect();
      const marker = `SECRET_${transport.label.replace(/\s+/g, '_').toUpperCase()}`;
      const slug = await createArtifact(owner, `${marker}_TITLE`, `# v1\n\n${marker}_SOURCE\n`);
      await seedReviewWork(server, await humanCookie(server), slug, marker);
      const secrets = [
        `${marker}_TITLE`,
        `${marker}_SOURCE`,
        `${marker}_INSTRUCTION`,
        `${marker}_PROPOSAL`,
        `${marker}_STAGED_PAYLOAD`,
      ];

      for (const uri of [
        `curio://${slug}/handoff/extra`,
        `curio://${slug}/handoff?raw=1`,
        `curio://${slug}/handoff#top`,
        `curio:///handoff`,
        `curio://${slug}//handoff`,
        `curio://${slug}/HANDOFF`,
        'not-a-curio-uri',
      ]) {
        expectNoDisclosure(deniedMessage(await readResource(owner, uri)), secrets);
      }

      // curio:read is required before any artifact lookup.
      const writer = await provisionCredential(server, 'parity@example.com', ['curio:write'], {
        name: 'handoff-writer',
      });
      const writerClient = await connect(writer.token);
      const writerMessage = deniedMessage(await readResource(writerClient, `curio://${slug}/handoff`));
      expect(writerMessage).toContain('curio:read');
      expectNoDisclosure(writerMessage, secrets);

      // The credential's artifact allowlist is applied on every read.
      const scoped = await provisionCredential(server, 'parity@example.com', ['curio:read'], {
        artifactScope: ['another-artifact'],
        name: 'handoff-scoped',
      });
      const scopedClient = await connect(scoped.token);
      expectNoDisclosure(
        deniedMessage(await readResource(scopedClient, `curio://${slug}/handoff`)),
        secrets,
      );

      // Missing and unauthorized slugs fail with one non-enumerating answer.
      const outsider = await provisionCredential(server, 'handoff-outsider@example.com', ['curio:read'], {
        name: 'handoff-outsider',
      });
      const outsiderClient = await connect(outsider.token);
      const unauthorized = deniedMessage(await readResource(outsiderClient, `curio://${slug}/handoff`));
      const missing = deniedMessage(await readResource(owner, 'curio://no-such-artifact/handoff'));
      expect(missing).toBe(unauthorized);
      expectNoDisclosure(unauthorized, secrets);

      // A revoked grant stops the very next read.
      const viewer = await provisionCredential(server, 'handoff-viewer@example.com', ['curio:read'], {
        name: 'handoff-viewer',
      });
      await grantViewer(server, slug, viewer.email);
      const viewerClient = await connect(viewer.token);
      const viewerText = textOf(await readResource(viewerClient, `curio://${slug}/handoff`));
      expect(viewerText).toContain('work_visible: false');
      expectNoDisclosure(viewerText, [`${marker}_INSTRUCTION`, `${marker}_PROPOSAL`, `${marker}_STAGED_PAYLOAD`]);
      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(await server.curio.deps.repo.revokeGrant(artifact!.id, viewer.email, Date.now())).toBe(true);
      const revokedGrant = deniedMessage(await readResource(viewerClient, `curio://${slug}/handoff`));
      expect(revokedGrant).toBe(unauthorized);

      // A revoked token cannot authenticate, and the failure still names no artifact data.
      const revoked = await provisionCredential(server, 'parity@example.com', ['curio:read'], {
        name: 'handoff-revoked',
      });
      const revokedClient = await connect(revoked.token);
      expect(textOf(await readResource(revokedClient, `curio://${slug}/handoff`))).toContain('version: 1');
      await revokeCredential(server, revoked);
      expectNoDisclosure(
        deniedMessage(await readResource(revokedClient, `curio://${slug}/handoff`)),
        secrets,
      );
    });
  });
}
