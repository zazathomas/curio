/**
 * Publish-time markup warnings (inline <script>, on*= handlers, SVG active content, DTD
 * entities), NUL rejection for JSON-submitted text content, and the REST-8 encoding gate on
 * titles, descriptions, change notes, and proposal metadata.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function warningsOf(body: unknown): string[] {
  const warnings = (body as { warnings?: unknown }).warnings;
  return Array.isArray(warnings) ? warnings.map((entry) => String(entry)) : [];
}

function publish(h: Harness, session: Session, body: Record<string, unknown>) {
  return webRequest(h, session, '/api/v1/artifacts', { method: 'POST', body });
}

describe('publish-time markup warnings', () => {
  it('warns on inline <script>, on*= handlers, embedded SVG <script>/xlink:href, and ENTITY in HTML', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'html-active@example.com');
    const res = await publish(harness, owner, {
      title: 'Active HTML',
      type: 'text/html',
      content: [
        '<!DOCTYPE html [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>',
        '<html><body>',
        '<p id="status" onclick="fetch(\'/api\')" onmouseover="track()">hi</p>',
        '<a href="https://example.com/Docs">plain links are fine</a>',
        '<script>document.getElementById("status").textContent = "ready";</script>',
        '<script type="application/json">{"inert": true}</script>',
        '<script src="./app.js"></script>',
        // Commented-out markup is not active content.
        '<!-- <p onclick="nope()">draft</p> -->',
        '<svg viewBox="0 0 10 10"><script>alert(1)</script><a xlink:href="https://evil.example/x">link</a><use href="#icon"/></svg>',
        '</body></html>',
      ].join('\n'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const warnings = warningsOf(res.body);

    expect(warnings.filter((w) => w.startsWith('Inline <script> block in HTML content'))).toHaveLength(1);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Inline event handler onclick= in HTML content runs inside Curio's sandboxed frame/),
        expect.stringMatching(/^Inline event handler onmouseover= in HTML content/),
        expect.stringMatching(/^SVG <script> in HTML content is not sanitized/),
        expect.stringContaining('External xlink:href="https://evil.example/x" inside <svg> in HTML content'),
        expect.stringMatching(/^<!DOCTYPE> declaration with <!ENTITY> in HTML content/),
      ]),
    );

    // Plain links, bundled scripts, inert data blocks, #fragment references, and comments
    // are not active content and never produce a warning.
    expect(warnings.join('\n')).not.toContain('example.com/Docs');
    expect(warnings.join('\n')).not.toContain('./app.js');
    expect(warnings.join('\n')).not.toContain('"inert"');
    expect(warnings.join('\n')).not.toContain('#icon');
    expect(warnings.join('\n')).not.toContain('onmouseover="track()" onclick');
    expect(warnings.join('\n')).not.toContain('nope');
  });

  it('warns on <script>, handlers, external href, and ENTITY in standalone SVG while sanitizing them away', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'svg-active@example.com');
    const res = await publish(harness, owner, {
      title: 'Active SVG',
      type: 'image/svg+xml',
      content: [
        '<?xml version="1.0"?>',
        '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" onload="alert(1)">',
        '<script>alert(2)</script>',
        '<a xlink:href="https://evil.example/">link</a>',
        '<image href="https://cdn.example.com/pic.png" />',
        '<rect width="10" height="10"/><use xlink:href="#rect"/>',
        '</svg>',
      ].join('\n'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ sanitized: true, type: 'image/svg+xml' });
    expect(warningsOf(res.body)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^SVG <script> in SVG content is removed by Curio's SVG sanitizer/),
        expect.stringMatching(/^Inline event handler onload= in SVG content is removed by Curio's SVG sanitizer/),
        expect.stringContaining('External xlink:href="https://evil.example/" in SVG content is removed'),
        expect.stringContaining('External href="https://cdn.example.com/pic.png" in SVG content is removed'),
        expect.stringMatching(/^<!DOCTYPE> declaration with <!ENTITY> in SVG content is stripped by Curio's SVG sanitizer/),
      ]),
    );

    // Warnings describe the submitted markup; the stored version is the sanitized one.
    const slug = String((res.body as { slug: string }).slug);
    const stored = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    const content = String((stored.body as { version: { content: string } }).version.content);
    expect(content).toContain('<use xlink:href="#rect"/>');
    for (const active of ['<script', 'onload', 'evil.example', 'pic.png', 'ENTITY']) {
      expect(content).not.toContain(active);
    }
  });

  it('scans only markup files in an HTML bundle and still reports CDN URLs from scripts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'bundle-active@example.com');
    const res = await publish(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      files: {
        'index.html':
          '<!doctype html><html><body><button onclick="go()">go</button><script src="app.js"></script></body></html>',
        'app.js': 'const template = "<p onclick=nope>"; el.onclick = () => {}; fetch("https://cdn.jsdelivr.net/npm/x");',
        'assets/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        'data.json': '{"template": "<script>alert(1)</script>"}',
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const warnings = warningsOf(res.body);

    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Inline event handler onclick= in file "index.html"/),
        expect.stringMatching(/^SVG <script> in file "assets\/logo\.svg" is not sanitized/),
        expect.stringContaining('External CDN URL "https://cdn.jsdelivr.net/npm/x" in file "app.js"'),
      ]),
    );
    // Script bodies and data files are not markup: their string literals never trip the active-content checks.
    expect(warnings.filter((w) => w.includes('file "app.js"'))).toHaveLength(1);
    expect(warnings.filter((w) => w.includes('file "data.json"'))).toHaveLength(0);
    expect(warnings.join('\n')).not.toContain('nope');
  });

  it('caps markup warnings at 20 per publish', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'capped@example.com');
    const links = Array.from({ length: 25 }, (_, i) => `<a xlink:href="https://host${i}.example/x">l</a>`).join('');
    const res = await publish(harness, owner, {
      title: 'Capped',
      type: 'text/html',
      content: `<!doctype html><p onclick="go()">x</p><svg>${links}</svg>`,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const warnings = warningsOf(res.body);
    expect(warnings).toHaveLength(20);
    expect(warnings[0]).toContain('onclick=');
    expect(warnings.filter((w) => w.includes('xlink:href="https://host'))).toHaveLength(19);
  });

  it('returns the same warnings on update and patch of HTML and SVG artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'update-active@example.com');
    const { slug } = await createArtifact(harness, owner, { title: 'Quiet', type: 'text/html', content: '<p>v1</p>' });

    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '<p onclick="go()">v2</p>' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(warningsOf(updated.body)).toEqual([
      expect.stringMatching(/^Inline event handler onclick= in HTML content/),
    ]);

    const patched = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 2,
        patches: [{ search: '<p onclick="go()">v2</p>', replace: '<p>v3</p><script>go()</script>' }],
      },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(warningsOf(patched.body)).toEqual([expect.stringMatching(/^Inline <script> block in HTML content/)]);

    const svg = await publish(harness, owner, {
      title: 'SVG update',
      type: 'image/svg+xml',
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
    });
    expect(warningsOf(svg.body)).toEqual([]);
    const svgSlug = String((svg.body as { slug: string }).slug);
    const svgUpdated = await webRequest(harness, owner, `/api/v1/artifacts/${svgSlug}`, {
      method: 'PUT',
      body: {
        parent_version: 1,
        // The sanitizer drops the <script>; the extra <circle> keeps the write from being a no-op.
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/><circle r="1"/><script>alert(1)</script></svg>',
      },
    });
    expect(svgUpdated.status, JSON.stringify(svgUpdated.body)).toBe(200);
    expect(warningsOf(svgUpdated.body)).toEqual([
      expect.stringMatching(/^SVG <script> in SVG content is removed by Curio's SVG sanitizer/),
    ]);
    expect(svgUpdated.body).toMatchObject({ sanitized: true, version: 2 });
  });

  it('leaves allowlisted CDN origins and inert markup untouched', async () => {
    harness = await createHarness({ env: { CDN_ALLOWLIST: 'https://cdn.example.com' } });
    const owner = await signIn(harness, 'allowlisted@example.com');
    const res = await publish(harness, owner, {
      title: 'Quiet HTML',
      type: 'text/html',
      content:
        '<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example.com/app.css"></head><body><script type="importmap">{"imports":{}}</script><svg><image href="https://cdn.example.com/pic.svg"/></svg></body></html>',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(warningsOf(res.body)).toEqual([]);
  });
});

describe('NUL bytes in JSON-submitted text', () => {
  it('rejects NUL in text/plain content with the line and column of the first byte', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'nul-text@example.com');
    const res = await publish(harness, owner, {
      title: 'NUL',
      type: 'text/plain',
      content: 'line one\nline \u0000 two',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line: 2, column: 6 });
    expect(String((res.body as { message: string }).message)).toBe(
      'Content contains a NUL byte (U+0000) at line 2, column 6.',
    );
  });

  it('rejects NUL inside a bundle file and names the file', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'nul-bundle@example.com');
    const res = await publish(harness, owner, {
      title: 'NUL bundle',
      type: 'text/html',
      files: { 'index.html': '<p>ok</p>', 'app.js': 'const x = "\u0000";' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 12 });
    expect(String((res.body as { message: string }).message)).toBe(
      'File "app.js" contains a NUL byte (U+0000) at line 1, column 12.',
    );
  });

  it('applies the encoding gate before JSON validation and on update and patch', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'nul-json@example.com');
    const json = await publish(harness, owner, {
      title: 'NUL JSON',
      type: 'application/json',
      content: '{"a":"\u0000"}',
    });
    expect(json.status, JSON.stringify(json.body)).toBe(422);
    expect(json.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 7 });

    const { slug } = await createArtifact(harness, owner, { title: 'Clean', type: 'text/plain', content: 'abc' });
    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: 'a\u0000b' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(422);
    expect(updated.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 2 });

    const patched = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      body: { parent_version: 1, patches: [{ search: 'abc', replace: 'a\u0000bc' }] },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(422);
    expect(patched.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 2 });

    const current = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect((current.body as { version: { version: number; content: string } }).version).toMatchObject({
      version: 1,
      content: 'abc',
    });
  });

  it('keeps rejecting U+FFFD and lone surrogates with the same error shape', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'surrogate@example.com');
    const replacement = await publish(harness, owner, { title: 'FFFD', type: 'text/plain', content: 'a\uFFFDb' });
    expect(replacement.status).toBe(422);
    expect(replacement.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 2 });

    const surrogate = await publish(harness, owner, { title: 'Lone', type: 'text/plain', content: 'a\uD800b' });
    expect(surrogate.status, JSON.stringify(surrogate.body)).toBe(422);
    expect(surrogate.body).toMatchObject({ error: 'encoding_invalid', line: 1, column: 2 });
    expect(String((surrogate.body as { message: string }).message)).toContain('U+FFFD');
  });
});

/** Minimal MCP client: one session per token, returning each tool result's `structuredContent`. */
async function mcpRequest(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
): Promise<{ headers: Headers; body: Record<string, unknown> }> {
  const res = await jsonRequest(h.app, '/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { headers: res.headers, body: res.body as Record<string, unknown> };
}

async function openMcpSession(h: Harness, token: string): Promise<string> {
  const init = await mcpRequest(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'encoding-regression', version: '1.0.0' },
  });
  const sessionId = init.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  await mcpRequest(h, token, 'notifications/initialized', {}, sessionId as string);
  return sessionId as string;
}

async function callMcpTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const { body } = await mcpRequest(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = body.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

describe('REST-8: NUL bytes and lone surrogates in titles and metadata', () => {
  // NUL is the 16th character; the unpaired high surrogate is the 5th.
  const QA_NUL_TITLE = 'QA retest: nult\u0000itle';
  const LONE_SURROGATE_TITLE = 'bad \uD800 title';

  /** The uniform 422 for a metadata string that fails the encoding gate (single-line fields). */
  function expectEncodingInvalid(
    res: { status: number; body: unknown },
    label: string,
    column: number,
    kind: 'NUL' | 'U+FFFD',
  ): void {
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line: 1, column });
    expect(String((res.body as { message: string }).message)).toBe(
      kind === 'NUL'
        ? `${label} contains a NUL byte (U+0000) at line 1, column ${column}.`
        : `${label} contains an invalid character (U+FFFD) at line 1, column ${column}.`,
    );
  }

  it('rejects NUL, U+FFFD, and lone surrogates in create titles, descriptions, and change notes', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'encoding-create@example.com');

    expectEncodingInvalid(
      await publish(harness, owner, { title: QA_NUL_TITLE, type: 'text/plain', content: 'ok' }),
      'Title',
      16,
      'NUL',
    );
    expectEncodingInvalid(
      await publish(harness, owner, { title: LONE_SURROGATE_TITLE, type: 'text/plain', content: 'ok' }),
      'Title',
      5,
      'U+FFFD',
    );
    expectEncodingInvalid(
      await publish(harness, owner, { title: 'bad \uFFFD title', type: 'text/plain', content: 'ok' }),
      'Title',
      5,
      'U+FFFD',
    );
    expectEncodingInvalid(
      await publish(harness, owner, { title: 'Fine', type: 'text/plain', content: 'ok', description: 'Overview \u0000 here' }),
      'Description',
      10,
      'NUL',
    );
    expectEncodingInvalid(
      await publish(harness, owner, { title: 'Fine', type: 'text/plain', content: 'ok', change_note: 'Fixes \u0000 bug' }),
      'Change note',
      7,
      'NUL',
    );

    // Every rejection happened before the insert: the library is still empty.
    const mine = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine');
    expect((mine.body as { artifacts: unknown[] }).artifacts).toHaveLength(0);
  });

  it('rejects invalid encoding in update titles and change notes without minting a version', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'encoding-update@example.com');
    const { slug } = await createArtifact(h, owner, { title: 'Clean', type: 'text/plain', content: 'abc' });
    const put = (body: Record<string, unknown>) =>
      webRequest(h, owner, `/api/v1/artifacts/${slug}`, { method: 'PUT', body });

    expectEncodingInvalid(await put({ parent_version: 1, title: QA_NUL_TITLE }), 'Title', 16, 'NUL');
    expectEncodingInvalid(
      await put({ parent_version: 1, content: 'abcd', change_note: 'Fixes \u0000 bug' }),
      'Change note',
      7,
      'NUL',
    );
    expectEncodingInvalid(await put({ parent_version: 1, title: LONE_SURROGATE_TITLE }), 'Title', 5, 'U+FFFD');

    const current = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect(current.body).toMatchObject({ title: 'Clean', current_version: 1, version: { content: 'abc' } });
  });

  it('rejects invalid encoding in metadata-only PATCH and in change notes on hunk PATCHes', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'encoding-patch@example.com');
    const { slug } = await createArtifact(h, owner, { title: 'Clean', type: 'text/plain', content: 'abc' });
    const patch = (body: Record<string, unknown>) =>
      webRequest(h, owner, `/api/v1/artifacts/${slug}`, { method: 'PATCH', body });

    expectEncodingInvalid(await patch({ title: QA_NUL_TITLE }), 'Title', 16, 'NUL');
    // A lone low surrogate is rejected exactly like a lone high surrogate.
    expectEncodingInvalid(await patch({ description: 'bad \uDFFF description' }), 'Description', 5, 'U+FFFD');
    expectEncodingInvalid(await patch({ title: 'Renamed', change_note: 'Fixes \u0000 bug' }), 'Change note', 7, 'NUL');
    // Hunk PATCH: the change note is gated before any hunk is applied.
    expectEncodingInvalid(
      await patch({ parent_version: 1, patches: [{ search: 'abc', replace: 'abcd' }], change_note: 'Fixes \u0000 bug' }),
      'Change note',
      7,
      'NUL',
    );

    const current = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect(current.body).toMatchObject({ title: 'Clean', description: null, current_version: 1, version: { content: 'abc' } });
  });

  it('rejects invalid encoding in fork, duplicate, save-as-template, and instantiate titles', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'encoding-copy@example.com');
    const { slug } = await createArtifact(h, owner, { title: 'Source', type: 'text/plain', content: 'abc' });
    const asTemplate = await webRequest(h, owner, `/api/v1/artifacts/${slug}/template`, {
      method: 'POST',
      body: { is_template: true },
    });
    expect(asTemplate.status, JSON.stringify(asTemplate.body)).toBe(200);
    const mine = async () =>
      ((await webRequest(h, owner, '/api/v1/artifacts?scope=mine')).body as { artifacts: unknown[] }).artifacts.length;
    const before = await mine();
    const post = (action: string, body: Record<string, unknown>) =>
      webRequest(h, owner, `/api/v1/artifacts/${slug}/${action}`, { method: 'POST', body });

    expectEncodingInvalid(await post('fork', { title: QA_NUL_TITLE }), 'Title', 16, 'NUL');
    expectEncodingInvalid(await post('duplicate', { title: LONE_SURROGATE_TITLE }), 'Title', 5, 'U+FFFD');
    expectEncodingInvalid(await post('save-as-template', { title: QA_NUL_TITLE }), 'Title', 16, 'NUL');
    expectEncodingInvalid(await post('instantiate', { title: QA_NUL_TITLE }), 'Title', 16, 'NUL');
    expectEncodingInvalid(
      await post('instantiate', { title: 'Valid', description: 'bad \uD800 description' }),
      'Description',
      5,
      'U+FFFD',
    );

    // No copy of any kind was created.
    expect(await mine()).toBe(before);
  });

  it('rejects invalid encoding in proposal titles and summaries without staging anything', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'encoding-proposal@example.com');
    const { slug } = await createArtifact(h, owner);
    const propose = (body: Record<string, unknown>) =>
      webRequest(h, owner, `/api/v1/artifacts/${slug}/proposals`, { method: 'POST', body });

    expectEncodingInvalid(await propose({ title: QA_NUL_TITLE, content: '# v2\n' }), 'Title', 16, 'NUL');
    expectEncodingInvalid(
      await propose({ title: 'Sharpen', summary: 'bad \uD800 summary', content: '# v2\n' }),
      'Summary',
      5,
      'U+FFFD',
    );
    expectEncodingInvalid(
      await propose({ title: 'Sharpen', summary: 'bad \uFFFD summary', content: '# v2\n' }),
      'Summary',
      5,
      'U+FFFD',
    );

    const listed = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/proposals`);
    expect((listed.body as { proposals: unknown[] }).proposals).toHaveLength(0);
  });

  it('applies the same gate to MCP curio_create and accepts valid emoji on every write path', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'encoding-mcp@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openMcpSession(h, token);
    const create = (args: Record<string, unknown>) => callMcpTool(h, token, sessionId, 'curio_create', args);

    expect(await create({ title: QA_NUL_TITLE, type: 'text/plain', content: 'ok' })).toMatchObject({
      isError: true,
      data: {
        error: 'encoding_invalid',
        line: 1,
        column: 16,
        message: 'Title contains a NUL byte (U+0000) at line 1, column 16.',
      },
    });
    expect(await create({ title: LONE_SURROGATE_TITLE, type: 'text/plain', content: 'ok' })).toMatchObject({
      isError: true,
      data: {
        error: 'encoding_invalid',
        line: 1,
        column: 5,
        message: 'Title contains an invalid character (U+FFFD) at line 1, column 5.',
      },
    });
    expect(await create({ title: 'Fine', type: 'text/plain', content: 'ok', description: 'Overview \u0000 here' })).toMatchObject({
      isError: true,
      data: {
        error: 'encoding_invalid',
        line: 1,
        column: 10,
        message: 'Description contains a NUL byte (U+0000) at line 1, column 10.',
      },
    });

    // Valid surrogate pairs (emoji, including a ZWJ sequence) and accented characters pass
    // through REST and MCP unchanged and round-trip from storage.
    const EMOJI_TITLE = '🚀 Launch — café';
    const created = await publish(harness, owner, {
      title: EMOJI_TITLE,
      type: 'text/plain',
      content: 'ok',
      description: 'Crème brûlée 🍰',
      change_note: 'Initial ✅',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ title: EMOJI_TITLE });
    const slug = String((created.body as { slug: string }).slug);

    const renamed = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      body: { title: '👩‍🚀 Renamed' },
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ title: '👩‍🚀 Renamed', metadata_updated: true });

    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: 'ok!', change_note: 'Emoji 🎉 note' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body).toMatchObject({ change_note: 'Emoji 🎉 note' });

    const viaMcp = await create({ title: EMOJI_TITLE, type: 'text/plain', content: 'ok' });
    expect(viaMcp.isError).toBe(false);
    expect(String(viaMcp.data.slug)).toMatch(/^\S+$/);
    const mcpStored = await webRequest(h, owner, `/api/v1/artifacts/${String(viaMcp.data.slug)}`);
    expect(mcpStored.body).toMatchObject({ title: EMOJI_TITLE });

    const stored = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect(stored.body).toMatchObject({
      title: '👩‍🚀 Renamed',
      description: 'Crème brûlée 🍰',
      version: { change_note: 'Emoji 🎉 note' },
    });
  });
});
