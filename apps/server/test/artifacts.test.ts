import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function cookieFrom(headers: Headers): string {
  const raw = headers.get('set-cookie') ?? '';
  return raw.match(/curio_session=([^;]+)/)?.[1] ?? '';
}

async function signIn(h: Harness, email = 'owner@example.com'): Promise<string> {
  const login = await jsonRequest(h.app, '/auth/local-login', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  expect(login.status).toBe(200);
  return cookieFrom(login.headers);
}

async function createArtifact(
  h: Harness,
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.body as Record<string, unknown> };
}

describe('artifact Focus mode default', () => {
  it('is owner-managed, applies to public and historical reads, and does not create a version', async () => {
    const h = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    harness = h;
    const owner = await signIn(h);
    const created = await createArtifact(h, owner, {
      title: 'Focus default', type: 'text/plain', content: 'Version one',
    });
    expect(created.status).toBe(201);
    const url = `/api/v1/artifacts/${created.body.slug}`;
    const mutate = (suffix: string, method: string, body: unknown, cookie = owner) =>
      jsonRequest(h.app, url + suffix, {
        method, body: JSON.stringify(body),
        headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
      });
    const setFocus = (enabled: unknown, cookie = owner) =>
      mutate('/focus-mode-default', 'PUT', { focus_mode_default: enabled }, cookie);

    expect((await mutate('/share', 'POST', { emails: ['editor@example.com'], role: 'editor' })).status).toBe(200);
    const editor = await signIn(h, 'editor@example.com');
    expect((await mutate('/public', 'POST', { public: true })).status).toBe(200);
    expect((await mutate('', 'PUT', { content: 'Version two', parent_version: 1 })).status).toBe(200);
    const initial = await jsonRequest(h.app, url);
    expect(initial.body).toMatchObject({ focus_mode_default: false, current_version: 2 });
    expect((await setFocus(true, editor)).status).toBe(403);
    expect((await setFocus('true')).status).toBe(400);
    expect((await setFocus(true)).body).toEqual({ focus_mode_default: true });

    const live = await jsonRequest(h.app, url, { headers: { 'if-none-match': initial.headers.get('etag') ?? '' } });
    expect(live.status).toBe(200);
    expect(live.body).toMatchObject({ focus_mode_default: true, current_version: 2 });
    expect((await jsonRequest(h.app, `${url}?version=1`, { headers: { cookie: `curio_session=${editor}` } })).body)
      .toMatchObject({ role: 'editor', focus_mode_default: true, version: { version: 1 } });
    expect((await jsonRequest(h.app, `${url}?version=1`)).body)
      .toMatchObject({ role: null, focus_mode_default: true, version: { version: 2 } });
    expect((await setFocus(false)).body).toEqual({ focus_mode_default: false });
    expect(await h.repo.listAudit({ action: 'artifact.focus_mode_default_updated' })).toHaveLength(2);
  });
});

describe('artifact create (LC-1, CM-1..CM-5)', () => {
  it('creates a markdown artifact with version 1 and canonical URLs', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Deploy notes',
      type: 'text/markdown',
      content: '# Deploy\n\nHello.',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      version: 1,
      capabilities: [],
      resource_uri: `curio://${created.body.slug}`,
    });
    expect(String(created.body.url)).toMatch(new RegExp(`^http://localhost:3000/a/${created.body.slug}$`));

    const fetched = await jsonRequest(harness.app, `/api/v1/artifacts/${created.body.slug}`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(fetched.status).toBe(200);
    const view = fetched.body as { version: { content: string; version: number }; title: string };
    expect(view.title).toBe('Deploy notes');
    expect(view.version.content).toContain('# Deploy');
    expect(view.version.version).toBe(1);
    // RD-9: private, revalidating cache headers + content-sha256/version ETag.
    expect(fetched.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate');
    expect(fetched.headers.get('etag')).toMatch(/^"[0-9a-f]{64}-v1-f0"$/);

    const revalidated = await jsonRequest(harness.app, `/api/v1/artifacts/${created.body.slug}`, {
      headers: { cookie: `curio_session=${cookie}`, 'if-none-match': fetched.headers.get('etag') ?? '' },
    });
    expect(revalidated.status).toBe(304);
  });

  it('creates multi-file HTML bundles and rejects traversal paths', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const ok = await createArtifact(harness, cookie, {
      title: 'Architecture explorer',
      type: 'text/html',
      files: {
        'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="app.js"></script></body></html>',
        'app.js': 'document.getElementById("app").textContent = "hi";',
        'graph.json': '{"nodes":[]}',
      },
    });
    expect(ok.status).toBe(201);

    const traversal = await createArtifact(harness, cookie, {
      title: 'Evil',
      type: 'text/html',
      files: { 'index.html': '<p>x</p>', '../escape.js': 'alert(1)' },
    });
    expect(traversal.status).toBe(422);
    expect(traversal.body).toMatchObject({ error: 'bundle_invalid' });

    const missingEntry = await createArtifact(harness, cookie, {
      title: 'No entry',
      type: 'text/html',
      files: { 'app.js': 'x' },
    });
    expect(missingEntry.status).toBe(422);
    expect(String(missingEntry.body.message)).toContain('entrypoint');
  });

  it('enforces size caps with the limit and observed size in the error', async () => {
    harness = await createHarness({ env: { MAX_CONTENT_BYTES: '32' } });
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'Too big',
      type: 'text/plain',
      content: 'x'.repeat(64),
    });
    expect(res.status).toBe(413);
    expect(String(res.body.message)).toContain('64');
    expect(String(res.body.message)).toContain('32');
    expect(res.body).toMatchObject({ limit: 32, observed: 64 });
  });

  it('rejects invalid UTF-8 replacement characters with line/column', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'Bad encoding',
      type: 'text/plain',
      content: 'line one\nline \uFFFD two',
    });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line: 2, column: 6 });
  });

  it('refuses capabilities blocked by policy', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const storage = await createArtifact(harness, cookie, {
      title: 'Tracker',
      type: 'text/html',
      content: '<p>tracker</p>',
      capabilities: ['storage'],
    });
    expect(storage.status).toBe(422);
    expect(storage.body).toMatchObject({ error: 'capability_blocked', capability: 'storage' });

    const downloads = await createArtifact(harness, cookie, {
      title: 'Downloadable',
      type: 'text/html',
      content: '<p>dl</p>',
      capabilities: ['downloads'],
    });
    expect(downloads.status).toBe(201);
    expect(downloads.body.capabilities).toEqual(['downloads']);
  });
});

describe('all Phase 1 MIME types (CM-2)', () => {
  const cases: { type: string; content: string; language?: string; check: (content: string) => void }[] = [
    { type: 'text/html', content: '<!doctype html><p id="x">html</p>', check: (c) => expect(c).toContain('id="x"') },
    {
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>react</p>; }',
      check: () => undefined,
    },
    { type: 'text/markdown', content: '# markdown', check: (c) => expect(c).toContain('# markdown') },
    { type: 'image/svg+xml', content: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', check: (c) => expect(c).toContain('<rect') },
    { type: 'application/vnd.curio.mermaid', content: 'flowchart LR\n  a --> b', check: (c) => expect(c).toContain('flowchart') },
    { type: 'application/vnd.curio.code', content: 'const x = 1;', language: 'typescript', check: (c) => expect(c).toContain('const x = 1;') },
    { type: 'text/csv', content: 'a,b\n1,2\n', check: (c) => expect(c).toContain('1,2') },
    { type: 'application/json', content: '{"ok":true}', check: (c) => expect(c).toContain('"ok"') },
    { type: 'text/plain', content: 'plain text', check: (c) => expect(c).toContain('plain text') },
  ];

  for (const testCase of cases) {
    it(`publishes and round-trips ${testCase.type}`, async () => {
      harness = await createHarness();
      const cookie = await signIn(harness, `mime-${testCase.type.replace(/[^a-z]+/g, '')}@example.com`);
      const created = await createArtifact(harness, cookie, {
        title: `Sample ${testCase.type}`,
        type: testCase.type,
        content: testCase.content,
        ...(testCase.language ? { language: testCase.language } : {}),
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);

      const fetched = await jsonRequest(harness.app, `/api/v1/artifacts/${created.body.slug}`, {
        headers: { cookie: `curio_session=${cookie}` },
      });
      expect(fetched.status).toBe(200);
      const view = fetched.body as { type: string; version: { content: string; type: string; language: string | null } };
      expect(view.type).toBe(testCase.type);
      expect(view.version.type).toBe(testCase.type);
      testCase.check(view.version.content);
      if (testCase.language) expect(view.version.language).toBe(testCase.language);

      // Download always works for the owner and is an attachment.
      const download = await harness!.app.fetch(
        new Request(`http://localhost:3000/api/v1/artifacts/${created.body.slug}/download`, {
          headers: { cookie: `curio_session=${cookie}` },
        }),
      );
      expect(download.status).toBe(200);
      expect(download.headers.get('content-disposition')).toContain('attachment');
      await harness.close();
      harness = undefined;
    });
  }
});

describe('react transpilation (CM-2, RD-1)', () => {
  it('reports TSX syntax errors with line and column', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'Broken app',
      type: 'application/vnd.curio.react',
      content: "import { useState } from 'react';\nexport default function App() {\n  const [n, setN] = useState(0)\n  return <div>{n}</div>\n",
    });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'transpile_failed' });
    expect(res.body.file).toBe('App.tsx');
    expect(typeof res.body.line).toBe('number');
    expect(typeof res.body.column).toBe('number');
  });

  it('compiles a single-file React artifact', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'Counter',
      type: 'application/vnd.curio.react',
      content: "import React, { useState } from 'react';\nexport default function App() { const [n] = useState(1); return <div>{n}</div>; }\n",
    });
    expect(res.status).toBe(201);
    expect(res.body.transpiled).toBe(true);
    const version = await harness.repo.findVersion(
      (await harness.repo.findArtifactBySlug(String(res.body.slug)))!.id,
      1,
    );
    expect(version?.compiledJs).toContain('jsx');
    expect(version?.compiledJs).toContain('"react"');
  });

  it('bundles relative files while keeping vendored imports external', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'Recharts dashboard',
      type: 'application/vnd.curio.react',
      files: {
        'App.tsx': [
          "import { BarChart, Bar } from 'recharts';",
          "import { Chart } from './Chart';",
          'export default function App() { return <Chart chart={<BarChart><Bar dataKey="v" /></BarChart>} />; }',
        ].join('\n'),
        'Chart.tsx': [
          "import { useMemo } from 'react';",
          'export function Chart({ chart }: { chart: React.ReactNode }) {',
          '  const label = useMemo(() => "ok", []);',
          '  return <section aria-label={label}>{chart}</section>;',
          '}',
        ].join('\n'),
      },
    });
    expect(res.status).toBe(201);
    const artifact = await harness.repo.findArtifactBySlug(String(res.body.slug));
    const version = await harness.repo.findVersion(artifact!.id, 1);
    const js = version?.compiledJs ?? '';
    // Vendored specifiers survive as imports for the runtime import map.
    expect(js).toContain('from "recharts"');
    expect(js).toContain('from "react"');
    // Relative bundle files are inlined.
    expect(js).toContain('aria-label');
    expect(js).not.toContain('./Chart');
  });

  it('requires an entrypoint for React bundles', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const res = await createArtifact(harness, cookie, {
      title: 'No entry',
      type: 'application/vnd.curio.react',
      files: { 'helper.tsx': 'export const x = 1;' },
    });
    expect(res.status).toBe(422);
    expect(String(res.body.message)).toContain('entrypoint');
  });
});

describe('svg sanitization (RD-1)', () => {
  it('strips scripts, handlers, foreignObject and external hrefs', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const malicious = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<script>alert("xss")</script>',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">html</div></foreignObject>',
      '<a xlink:href="https://evil.example.com/x"><text>link</text></a>',
      '<image href="javascript:alert(2)"/>',
      '<rect width="10" height="10" fill="url(javascript:alert(3))" onclick="alert(4)"/>',
      '<circle r="4" cx="5" cy="5"/>',
      '<use href="#local" />',
      '</svg>',
    ].join('');
    const res = await createArtifact(harness, cookie, {
      title: 'Sanitized',
      type: 'image/svg+xml',
      content: malicious,
    });
    expect(res.status).toBe(201);
    expect(res.body.sanitized).toBe(true);

    const fetched = await jsonRequest(harness.app, `/api/v1/artifacts/${res.body.slug}`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    const content = (fetched.body as { version: { content: string } }).version.content;
    expect(content).not.toMatch(/<script/i);
    expect(content).not.toMatch(/onload|onclick/i);
    expect(content).not.toMatch(/foreignObject/i);
    expect(content).not.toContain('evil.example.com');
    expect(content).not.toMatch(/javascript:/i);
    // Legitimate markup survives, including internal fragment references.
    expect(content).toContain('<circle');
    expect(content).toContain('href="#local"');
  });
});

describe('update, patch, optimistic locking (LC-2, VS-3)', () => {
  it('writes immutable versions and returns a 409 diff for a stale parent', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Doc',
      type: 'text/markdown',
      content: '# v1\n',
    });
    const slug = String(created.body.slug);

    const updated = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# v2\n', parent_version: 1, change_note: 'second' }),
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ version: 2 });

    const stale = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# v3\n', parent_version: 1 }),
    });
    expect(stale.status).toBe(409);
    const body = stale.body as { error: string; current_version: number; parent_version: number; diff: string };
    expect(body.error).toBe('version_conflict');
    expect(body.current_version).toBe(2);
    expect(body.parent_version).toBe(1);
    expect(body.diff).toContain('-# v1');
    expect(body.diff).toContain('+# v2');

    const versions = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/versions`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((versions.body as { versions: unknown[] }).versions).toHaveLength(2);
  });

  it('applies search-and-replace patches and reports mismatches actionably', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Dashboard',
      type: 'text/html',
      files: {
        'index.html': '<div id="root"></div>',
        'data.json': '{\n  "regions": [\n    { "region": "us-east", "failures": 14 }\n  ]\n}',
      },
    });
    const slug = String(created.body.slug);

    const patched = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        parent_version: 1,
        change_note: 'add eu-west',
        patches: [
          {
            file: 'data.json',
            search: '    { "region": "us-east", "failures": 14 }\n  ]',
            replace: '    { "region": "us-east", "failures": 14 },\n    { "region": "eu-west", "failures": 6 }\n  ]',
          },
        ],
      }),
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ version: 2, applied_hunks: 1 });

    const fetched = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((fetched.body as { version: { files: Record<string, string> } }).version.files['data.json']).toContain(
      'eu-west',
    );

    const miss = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        parent_version: 2,
        patches: [{ file: 'data.json', search: '"failures": 99', replace: '"failures": 0' }],
      }),
    });
    expect(miss.status).toBe(422);
    const missBody = miss.body as { error: string; candidates: { line: number; text: string }[] };
    expect(missBody.error).toBe('patch_failed');
    expect(missBody.candidates.length).toBeGreaterThan(0);

    const ambiguous = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        parent_version: 2,
        patches: [{ file: 'data.json', search: '"region"', replace: '"zone"' }],
      }),
    });
    expect(ambiguous.status).toBe(422);
    const ambiguousBody = ambiguous.body as { match_lines: number[] };
    expect(ambiguousBody.match_lines.length).toBe(2);
  });

  it('diffs any two versions', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Doc',
      type: 'text/markdown',
      content: 'alpha\nbeta\n',
    });
    const slug = String(created.body.slug);
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: 'alpha\ngamma\n', parent_version: 1 }),
    });
    const diff = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/diff?from=1&to=2`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(diff.status).toBe(200);
    const body = diff.body as { unified: string; from: { version: number }; to: { version: number } };
    expect(body.from.version).toBe(1);
    expect(body.to.version).toBe(2);
    expect(body.unified).toContain('-beta');
    expect(body.unified).toContain('+gamma');
  });
});

describe('listing (LC-4)', () => {
  it('supports mine/shared/public scopes, search, type filter and cursor pagination', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const cookie = await signIn(harness);
    for (let i = 0; i < 3; i++) {
      await createArtifact(harness, cookie, {
        title: `Note ${i}`,
        type: i === 2 ? 'text/csv' : 'text/markdown',
        content: i === 1 ? 'needle content' : `body ${i}`,
      });
    }
    const mine = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(mine.status).toBe(200);
    expect((mine.body as { artifacts: unknown[] }).artifacts).toHaveLength(3);

    const searched = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine&query=needle', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((searched.body as { artifacts: { title: string }[] }).artifacts.map((a) => a.title)).toEqual(['Note 1']);

    const typed = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine&type=text/csv', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((typed.body as { artifacts: unknown[] }).artifacts).toHaveLength(1);

    const page1 = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine&limit=2', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    const cursor = (page1.body as { next_cursor: string | null }).next_cursor;
    expect(cursor).toBeTruthy();
    const page2 = await jsonRequest(harness.app, `/api/v1/artifacts?scope=mine&limit=2&cursor=${cursor}`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((page2.body as { artifacts: unknown[] }).artifacts).toHaveLength(1);
    expect((page2.body as { next_cursor: string | null }).next_cursor).toBeNull();

    // Public scope is hidden when policy is disabled.
    await harness.curio.deps.policy.update({ POLICY_PUBLIC_LINKS: false }, null);
    harness.curio.deps.policy.invalidate();
    const publicOff = await jsonRequest(harness.app, '/api/v1/artifacts?scope=public', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect((publicOff.body as { artifacts: unknown[] }).artifacts).toHaveLength(0);
  });

  it('lists artifacts shared with a grantee (shared scope)', async () => {
    harness = await createHarness();
    const ownerCookie = await signIn(harness, 'owner2@example.com');
    const created = await createArtifact(harness, ownerCookie, {
      title: 'Shared doc',
      type: 'text/markdown',
      content: 'shared',
    });
    const owner = await harness.repo.findUserByEmail('owner2@example.com');
    const artifact = await harness.repo.findArtifactBySlug(String(created.body.slug));
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'grantee@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner!.id,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const granteeCookie = await signIn(harness, 'grantee@example.com');
    const shared = await jsonRequest(harness.app, '/api/v1/artifacts?scope=shared', {
      headers: { cookie: `curio_session=${granteeCookie}` },
    });
    expect(shared.status).toBe(200);
    const items = (shared.body as { artifacts: { title: string; role: string }[] }).artifacts;
    expect(items.map((item) => item.title)).toEqual(['Shared doc']);
    expect(items[0]?.role).toBe('viewer');
  });
});

describe('conditional reads (RD-9, P2 #14)', () => {
  it('revalidates with a weak validator, a list, and `*` on the live and version views', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Revalidation', type: 'text/markdown', content: '# One',
    });
    expect(created.status).toBe(201);
    const slug = String(created.body.slug);
    const get = (path: string, ifNoneMatch: string) =>
      jsonRequest(harness!.app, path, {
        headers: { cookie: `curio_session=${cookie}`, 'if-none-match': ifNoneMatch },
      });

    const live = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, { headers: { cookie: `curio_session=${cookie}` } });
    const etag = live.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}-v1-f0"$/);

    // A gzip-encoding intermediary downgrades the validator to `W/"..."`; RFC 9110 compares weakly.
    expect((await get(`/api/v1/artifacts/${slug}`, `W/${etag}`)).status).toBe(304);
    expect((await get(`/api/v1/artifacts/${slug}`, `"stale", ${etag}`)).status).toBe(304);
    expect((await get(`/api/v1/artifacts/${slug}`, '*')).status).toBe(304);
    expect((await get(`/api/v1/artifacts/${slug}`, 'W/"other"')).status).toBe(200);

    // The historical view revalidates too, against its own version-scoped tag.
    const version = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/versions/1`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    const versionTag = version.headers.get('etag') ?? '';
    expect(versionTag).toBe(etag);
    const revalidated = await get(`/api/v1/artifacts/${slug}/versions/1`, `W/${versionTag}`);
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');

    // A newer version invalidates the old tag on both endpoints.
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# Two', parent_version: 1 }),
    });
    expect((await get(`/api/v1/artifacts/${slug}`, `W/${etag}`)).status).toBe(200);
    // The pinned historical view of version 1 is still revalidatable against its old tag.
    expect((await get(`/api/v1/artifacts/${slug}/versions/1`, `W/${versionTag}`)).status).toBe(304);
  });
});

describe('library search escaping (P2 #3)', () => {
  it('treats `%` and `_` as literal characters, never as LIKE wildcards', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    for (const title of ['Progress 100% done', 'snake_case notes', 'plain notes']) {
      const created = await createArtifact(harness, cookie, { title, type: 'text/markdown', content: 'body' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    }
    // A lone `%` used to match every artifact in the library.
    const search = async (needle: string): Promise<string[]> => {
      const res = await jsonRequest(harness!.app, `/api/v1/artifacts?scope=mine&query=${encodeURIComponent(needle)}`, {
        headers: { cookie: `curio_session=${cookie}` },
      });
      expect(res.status).toBe(200);
      return (res.body as { artifacts: { title: string }[] }).artifacts.map((artifact) => artifact.title);
    };
    expect(await search('%')).toEqual(['Progress 100% done']);
    expect(await search('_')).toEqual(['snake_case notes']);
    expect(await search('100% done')).toEqual(['Progress 100% done']);
    expect(await search('snake_case')).toEqual(['snake_case notes']);
  });
});

describe('delete and downloads (LC-3, EX-1)', () => {
  it('soft deletes for the owner and hides the artifact afterwards', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Temporary',
      type: 'text/plain',
      content: 'bye',
    });
    const slug = String(created.body.slug);
    const deleted = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ deleted: true });

    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    // SEC-1: a soft-deleted artifact answers with the uniform 403, never a 404 that would
    // confirm the slug existed.
    expect(after.status).toBe(403);
    expect(after.body).toEqual({ error: 'access_denied', message: 'You do not have access to this artifact.' });
    const stored = await harness.repo.findArtifactBySlugAnyState(slug);
    expect(stored?.deletedAt).not.toBeNull();
    expect(stored?.purgeAfter).toBeGreaterThan(stored!.deletedAt!);
  });

  it('serves raw and zip downloads as attachments with nosniff', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const single = await createArtifact(harness, cookie, {
      title: 'Raw',
      type: 'text/csv',
      content: 'a,b\n1,2\n',
    });
    const raw = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${single.body.slug}/download`, {
        headers: { cookie: `curio_session=${cookie}` },
      }),
    );
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-disposition')).toContain('attachment');
    expect(raw.headers.get('content-disposition')).toContain('.csv');
    expect(raw.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await raw.text()).toContain('a,b');

    const bundle = await createArtifact(harness, cookie, {
      title: 'Bundle',
      type: 'text/html',
      files: { 'index.html': '<p>hi</p>', 'app.js': 'console.log(1)' },
    });
    const zip = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${bundle.body.slug}/download`, {
        headers: { cookie: `curio_session=${cookie}` },
      }),
    );
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect(zip.headers.get('content-disposition')).toContain('.zip');
    const bytes = new Uint8Array(await zip.arrayBuffer());
    expect(bytes[0]).toBe(0x50); // PK zip magic
    expect(bytes[1]).toBe(0x4b);
  });

  it('audits downloads', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Audited',
      type: 'text/plain',
      content: 'x',
    });
    await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${created.body.slug}/download`, {
        headers: { cookie: `curio_session=${cookie}` },
      }),
    );
    const audit = await harness.repo.listAudit({ action: 'artifact.downloaded' });
    expect(audit).toHaveLength(1);
  });
});

describe('SSE live updates (RD-7)', () => {
  it('pushes version_updated to an open viewer after a patch', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Live',
      type: 'text/markdown',
      content: 'v1 content\n',
    });
    const slug = String(created.body.slug);

    const controller = new AbortController();
    const response = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${slug}/events`, {
        headers: { cookie: `curio_session=${cookie}` },
        signal: controller.signal,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string, timeoutMs = 5000): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; buffer=${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 250),
          ),
        ]);
        if (chunk.done && !chunk.value) continue;
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
      return buffer;
    };

    await readUntil('event: ready');
    const patched = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        parent_version: 1,
        patches: [{ search: 'v1 content', replace: 'v2 content' }],
      }),
    });
    expect(patched.status).toBe(200);

    const streamed = await readUntil('event: version_updated');
    expect(streamed).toContain('"version":2');
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  it('denies the stream to anonymous viewers when public links are off', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness);
    const created = await createArtifact(harness, cookie, {
      title: 'Private',
      type: 'text/plain',
      content: 'x',
    });
    const anonymous = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${created.body.slug}/events`),
    );
    expect(anonymous.status).toBe(403);
  });
});
