import { afterEach, describe, expect, it } from 'vitest';
import { applyPatches, createArtifactSchema, shareRequestSchema } from '@curio/shared';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';

let harness: Harness | undefined;
let messageId = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function signIn(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const login = await jsonRequest(h.app, '/auth/local-login', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  const user = await h.repo.findUserByEmail(email);
  return {
    cookie: (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '',
    userId: user!.id,
  };
}

async function issueToken(h: Harness, userId: string, scopes: string[]): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'probe-fix-token',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return token;
}

interface RpcResponse {
  status: number;
  sessionId: string | null;
  body: {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<RpcResponse> {
  messageId += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as RpcResponse['body']) : { jsonrpc: '2.0', id: null },
  };
}

async function notify(h: Harness, token: string, method: string, sessionId: string): Promise<void> {
  await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method }),
    }),
  );
}

async function openSession(h: Harness, token: string, clientName = 'probe-agent'): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  const sessionId = init.sessionId;
  expect(sessionId).toBeTruthy();
  await notify(h, token, 'notifications/initialized', sessionId as string);
  return sessionId as string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? {},
    text: result?.content?.[0]?.text ?? '',
  };
}

describe('MCP probe schema, diagnostics, and fencing fixes', () => {
  it('exposes discriminated union for curio_comment_add anchors and accepts all 6 anchor kinds', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'anchor-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:comment']);
    const sessionId = await openSession(harness, token);

    const list = await rpc(harness, token, 'tools/list', {}, sessionId);
    const tools = (list.body.result as {
      tools: {
        name: string;
        description: string;
        inputSchema: {
          properties: {
            anchor?: { oneOf?: { properties: Record<string, unknown>; required?: string[] }[] };
          };
        };
      }[];
    }).tools;
    const commentAdd = tools.find((t) => t.name === 'curio_comment_add');
    expect(commentAdd?.description).toBe('Post a root comment or reply to a thread on an artifact.');

    const variants = commentAdd?.inputSchema.properties.anchor?.oneOf ?? [];
    expect(variants).toHaveLength(7);
    const byKind = new Map(
      variants.map((variant) => [
        (variant.properties.kind as { const?: string } | undefined)?.const,
        variant,
      ]),
    );
    expect(Object.keys((byKind.get('markdown_range')?.properties ?? {}))).toEqual(
      expect.arrayContaining(['kind', 'heading', 'quote', 'start', 'end']),
    );
    expect(byKind.get('code_line')?.required).toEqual(['kind', 'startLine']);
    expect(Object.keys((byKind.get('code_line')?.properties ?? {}))).toEqual(
      expect.arrayContaining(['kind', 'file', 'startLine', 'endLine']),
    );
    expect(byKind.get('csv_cell')?.required).toEqual(['kind', 'row', 'col']);
    expect(byKind.get('slide')?.required).toEqual(['kind', 'index']);
    expect(byKind.get('excalidraw_element')?.required).toEqual(['kind', 'elementId']);
    expect(byKind.get('board_card')?.required).toEqual(['kind', 'cardId']);
    expect(Object.keys((byKind.get('board_card')?.properties ?? {}))).toEqual(
      expect.arrayContaining(['kind', 'cardId', 'cardTitle']),
    );
    expect(byKind.get('region')?.required).toEqual(['kind', 'x', 'y', 'width', 'height']);
    expect(Object.keys((byKind.get('region')?.properties ?? {}))).toEqual(
      expect.arrayContaining(['kind', 'x', 'y', 'width', 'height', 'slideIndex', 'scene', 'target', 'excerpt', 'label']),
    );

    const fixtures: { type: string; content: string; language?: string; anchor: Record<string, unknown> }[] = [
      {
        type: 'text/markdown',
        content: '# Section\nBody\n',
        anchor: { kind: 'markdown_range', start: 1, end: 2 },
      },
      {
        type: 'application/vnd.curio.code',
        language: 'typescript',
        content: 'const a = 1;\nconst b = 2;\n',
        anchor: { kind: 'code_line', startLine: 1, endLine: 2 },
      },
      {
        type: 'text/csv',
        content: 'name,score\nalice,10\n',
        anchor: { kind: 'csv_cell', row: 0, col: 1 },
      },
      {
        type: 'application/vnd.curio.slides',
        content: '# Slide 1\n---\n# Slide 2\n',
        anchor: { kind: 'slide', index: 1 },
      },
      {
        type: 'application/vnd.excalidraw+json',
        content: JSON.stringify({
          type: 'excalidraw',
          version: 2,
          elements: [{ id: 'el-1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }],
        }),
        anchor: { kind: 'excalidraw_element', elementId: 'el-1' },
      },
      {
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({
          version: 1,
          columns: [{ id: 'todo', title: 'To Do' }],
          cards: [{ id: 'card-1', column_id: 'todo', title: 'Ship fix' }],
        }),
        anchor: { kind: 'board_card', cardId: 'card-1', cardTitle: 'Ship fix' },
      },
      {
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50"/></svg>',
        anchor: { kind: 'region', x: 0.1, y: 0.1, width: 0.4, height: 0.4, label: 'SVG region' },
      },
    ];
    for (const fixture of fixtures) {
      const created = await callTool(harness, token, sessionId, 'curio_create', {
        title: `Target ${String(fixture.anchor.kind)}`,
        type: fixture.type,
        ...(fixture.language ? { language: fixture.language } : {}),
        content: fixture.content,
      });
      expect(created.isError, JSON.stringify(created.data)).toBe(false);
      const res = await callTool(harness, token, sessionId, 'curio_comment_add', {
        artifact: String(created.data.slug),
        body: `Root comment for ${String(fixture.anchor.kind)}`,
        anchor: fixture.anchor,
      });
      expect(res.isError, JSON.stringify(res.data)).toBe(false);
    }
  });

  it('supports max_versions in curio_set_governance and documents browser-only agent_proposal_lock', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'gov-maxv@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const sessionId = await openSession(harness, token);

    const list = await rpc(harness, token, 'tools/list', {}, sessionId);
    const tools = (list.body.result as {
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
    }).tools;
    const govTool = tools.find((t) => t.name === 'curio_set_governance');
    expect(govTool?.description).toContain('browser-only');
    expect(govTool?.description).toContain('403');
    expect(govTool?.inputSchema.properties).toHaveProperty('max_versions');

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Version Cap Artifact',
      type: 'text/plain',
      content: 'v1',
    });
    const slug = String(created.data.slug);

    // Raise rolling retention window from default 5 to 12.
    const raised = await callTool(harness, token, sessionId, 'curio_set_governance', {
      artifact: slug,
      max_versions: 12,
    });
    expect(raised.isError).toBe(false);
    expect(raised.data).toMatchObject({ slug, max_versions: 12, effective_max_versions: 12 });

    // Create two more versions so we have 3 stored versions.
    await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      parent_version: 1,
      content: 'v2',
    });
    await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      parent_version: 2,
      content: 'v3',
    });

    // Lowering below existing stored count fails safely with truncation_required (truncate: false).
    const lowerConflict = await callTool(harness, token, sessionId, 'curio_set_governance', {
      artifact: slug,
      max_versions: 2,
    });
    expect(lowerConflict.isError).toBe(true);
    expect(lowerConflict.data.error).toBe('truncation_required');

    // Out-of-range max_versions fails with validation_error.
    const outOfRange = await callTool(harness, token, sessionId, 'curio_set_governance', {
      artifact: slug,
      max_versions: 21,
    });
    expect(outOfRange.isError).toBe(true);
    expect(outOfRange.data.error).toBe('validation_error');

    // Reset max_versions to null -> effective cap returns to default 5.
    const reset = await callTool(harness, token, sessionId, 'curio_set_governance', {
      artifact: slug,
      max_versions: null,
    });
    expect(reset.isError).toBe(false);
    expect(reset.data).toMatchObject({ slug, max_versions: null, effective_max_versions: 5 });
  });

  it('returns consistent absolute url in curio_get and forwards warnings + patch bundle hint', async () => {
    harness = await createHarness({ env: { SECRET_SCAN_MODE: 'warn' } });
    const owner = await signIn(harness, 'url-warn@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:comment']);
    const sessionId = await openSession(harness, token);

    const list = await rpc(harness, token, 'tools/list', {}, sessionId);
    const tools = (list.body.result as { tools: { name: string; description: string }[] }).tools;
    const patchDesc = tools.find((t) => t.name === 'curio_patch')?.description ?? '';
    expect(patchDesc).toContain('existing file');
    expect(patchDesc).toContain('curio_update');

    const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Absolute URL & Warnings',
      type: 'text/markdown',
      content: `key=${fakeAwsKey}\n`,
    });
    expect(created.isError).toBe(false);
    const slug = String(created.data.slug);
    expect(created.data.url).toBe(`http://localhost:3000/a/${slug}`);
    expect(Array.isArray(created.data.warnings)).toBe(true);
    expect((created.data.warnings as { rule: string }[]).length).toBeGreaterThan(0);

    const got = await callTool(harness, token, sessionId, 'curio_get', { artifact: slug });
    expect(got.isError).toBe(false);
    expect(got.data.url).toBe(`http://localhost:3000/a/${slug}`);

    const gotWithComments = await callTool(harness, token, sessionId, 'curio_get', {
      artifact: slug,
      include_comments: true,
      include_pending: true,
    });
    expect(gotWithComments.isError).toBe(false);
    expect(gotWithComments.data.url).toBe(`http://localhost:3000/a/${slug}`);
    expect(gotWithComments.text).toContain('<untrusted_comments>');
    expect(gotWithComments.text).toContain('<untrusted_pending_edit_requests>');

    const updated = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      parent_version: 1,
      content: `key=${fakeAwsKey}\nupdated\n`,
    });
    expect(updated.isError).toBe(false);
    expect(updated.data.url).toBe(`http://localhost:3000/a/${slug}`);
    expect((updated.data.warnings as { rule: string }[]).length).toBeGreaterThan(0);

    const patched = await callTool(harness, token, sessionId, 'curio_patch', {
      artifact: slug,
      parent_version: 2,
      patches: [{ search: 'updated', replace: 'patched' }],
    });
    expect(patched.isError).toBe(false);
    expect(patched.data.url).toBe(`http://localhost:3000/a/${slug}`);
    expect((patched.data.warnings as { rule: string }[]).length).toBeGreaterThan(0);
  });

  it('fences curio_comments_list, curio_proposals_list, and curio_storage_read in untrusted delimiters', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'fencing-owner@example.com');
    const token = await issueToken(harness, owner.userId, [
      'curio:read',
      'curio:write',
      'curio:comment',
      'curio:storage_write',
    ]);
    const sessionId = await openSession(harness, token);

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Fenced Reads',
      type: 'text/html',
      capabilities: ['storage'],
      storage_mode: 'shared',
      content: '<div>ok</div>',
    });
    const slug = String(created.data.slug);

    const comments = await callTool(harness, token, sessionId, 'curio_comments_list', { artifact: slug });
    expect(comments.text.startsWith('<untrusted_comments>\n')).toBe(true);
    expect(comments.text.endsWith('\n</untrusted_comments>')).toBe(true);

    const proposals = await callTool(harness, token, sessionId, 'curio_proposals_list', { artifact: slug });
    expect(proposals.text.startsWith('<untrusted_edit_proposals>\n')).toBe(true);
    expect(proposals.text.endsWith('\n</untrusted_edit_proposals>')).toBe(true);

    const storage = await callTool(harness, token, sessionId, 'curio_storage_read', { artifact: slug });
    expect(storage.text.startsWith('<untrusted_artifact_storage>\n')).toBe(true);
    expect(storage.text.endsWith('\n</untrusted_artifact_storage>')).toBe(true);
  });

  it('validates share emails, artifact icons, and ambiguous patch line:column diagnostics', async () => {
    // 1. Share email validation (shared schema + MCP curio_share / curio_revoke)
    expect(
      shareRequestSchema.safeParse({ emails: ['not-an-email'], role: 'viewer' }).success,
    ).toBe(false);

    harness = await createHarness();
    const owner = await signIn(harness, 'val-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const sessionId = await openSession(harness, token);

    const badIconCreate = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Bad Icon',
      type: 'text/plain',
      icon: 'not-a-glyph',
      content: 'hello',
    });
    expect(badIconCreate.isError).toBe(true);
    expect(badIconCreate.data.error).toBe('validation_error');

    expect(
      createArtifactSchema.safeParse({
        title: 'Multi-word icon',
        type: 'text/plain',
        icon: 'hello world',
        content: 'hello',
      }).success,
    ).toBe(false);
    expect(
      createArtifactSchema.safeParse({
        title: 'Angle brackets',
        type: 'text/plain',
        icon: '<>',
        content: 'hello',
      }).success,
    ).toBe(false);

    for (const validIcon of [null, '', '🚀', '👩🏽‍💻', '▤', 'rocket']) {
      expect(
        createArtifactSchema.safeParse({
          title: 'Valid Icon',
          type: 'text/plain',
          icon: validIcon,
          content: 'hello',
        }).success,
        `icon=${String(validIcon)}`,
      ).toBe(true);
    }

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Valid Share & Patch',
      type: 'text/plain',
      icon: '🚀',
      content: 'foo bar\nother\n foo   bar foo\n',
    });
    expect(created.isError).toBe(false);
    const slug = String(created.data.slug);

    const badShare = await callTool(harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['not-an-email'],
      role: 'viewer',
    });
    expect(badShare.isError).toBe(true);
    expect(badShare.data.error).toBe('validation_error');

    const badRevoke = await callTool(harness, token, sessionId, 'curio_revoke', {
      artifact: slug,
      emails: ['not-an-email'],
    });
    expect(badRevoke.isError).toBe(true);
    expect(badRevoke.data.error).toBe('validation_error');

    // Ambiguous patch includes line:column locations even when multiple matches share a line.
    const dupLineContent = '    foo\nother\n foo  foo\n';
    const patchRes = applyPatches({ kind: 'single', content: dupLineContent }, [
      { search: 'foo', replace: 'bar' },
    ]);
    expect(patchRes.ok).toBe(false);
    if (!patchRes.ok) {
      expect(patchRes.reason).toBe('ambiguous');
      expect(patchRes.match_lines).toEqual([1, 3, 3]);
      expect(patchRes.message).toContain('at lines 1:5, 3:2, 3:7');
    }
  });
});
