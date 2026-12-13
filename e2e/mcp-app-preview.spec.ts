import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createAgentToken, createArtifact, signIn } from './helpers';
import { previewResourceHtml } from '../apps/server/src/services/mcpApp';

/**
 * MCP Apps static preview (Phase 3, item 3.1) in a browser host.
 *
 * The harness is a genuine, offline MCP Apps host: it negotiates
 * `io.modelcontextprotocol/ui`, embeds the server's fixed `ui://curio/preview.html`
 * document in a `sandbox="allow-scripts"` iframe on a different, opaque origin,
 * performs the `ui/initialize` → `ui/notifications/initialized` handshake and
 * only then sends `ui/notifications/tool-result`. It also validates `ui/open-link`.
 *
 * The artifact is version 1 while the current version is 2, so a stale preview is
 * detectable. Its body contains markup that must stay inert text and never execute.
 */

const APP_FRAME_ORIGIN = 'http://curio-app.test';
const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const UI_CAPABILITIES = {
  extensions: {
    'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  },
};

interface RpcBody {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

let rpcId = 100;

async function mcp(
  request: APIRequestContext,
  token: string,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
): Promise<{ status: number; sessionId: string | undefined; body: RpcBody }> {
  rpcId += 1;
  const response = await request.post('/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    data: { jsonrpc: '2.0', id: rpcId, method, params },
  });
  const session = response.headers()['mcp-session-id'];
  expect(response.status(), await response.text()).toBe(200);
  return { status: response.status(), sessionId: session, body: (await response.json()) as RpcBody };
}

async function openSession(
  request: APIRequestContext,
  token: string,
  capabilities: Record<string, unknown> = UI_CAPABILITIES,
): Promise<string> {
  const init = await mcp(request, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities,
    clientInfo: { name: 'playwright-apps-host', version: '1.0.0' },
  });
  expect(init.sessionId, JSON.stringify(init.body)).toBeTruthy();
  const response = await request.post('/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'mcp-session-id': init.sessionId as string,
    },
    data: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  expect(response.status()).toBe(202);
  return init.sessionId as string;
}

function toolByName(body: RpcBody, name: string): Record<string, unknown> {
  const tools = (body.result as { tools: Record<string, unknown>[] } | undefined)?.tools ?? [];
  const tool = tools.find((entry) => entry.name === name);
  expect(tool, `${name} should be advertised`).toBeDefined();
  return tool as Record<string, unknown>;
}

function callResult(body: RpcBody): Record<string, unknown> {
  expect(body.error, JSON.stringify(body)).toBeUndefined();
  return (body.result ?? {}) as Record<string, unknown>;
}

/** Serialize data for an inline host script without allowing a closing script tag. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

interface HostData {
  slug: string;
  version: number;
  expectedUrl: string;
  result: Record<string, unknown>;
  /** Omit the `openLinks` host capability to exercise the safe URL fallback. */
  openLinks?: boolean;
  /** Hold the `ui/open-link` reply until the test calls `__replyOpenLink`. */
  deferOpenLink?: boolean;
  /** Reply with a deliberately incompatible negotiated protocol version. */
  hostProtocolVersion?: string;
}

/**
 * A minimal, offline MCP Apps host. It records the handshake, validates the exact
 * destination, and exposes helpers the test uses to forge messages.
 */
function hostDocument(data: HostData): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>MCP Apps host</title></head>
<body>
<iframe id="app" title="Curio preview" sandbox="allow-scripts" style="width:480px;height:360px"></iframe>
<script>
(function () {
  'use strict';
  var DATA = ${inlineJson(data)};
  var APP_ORIGIN = ${inlineJson(APP_FRAME_ORIGIN)};
  var frame = document.getElementById('app');
  var OPEN_LINKS = DATA.openLinks !== false;
  var DEFER_OPEN_LINK = DATA.deferOpenLink === true;
  var HOST_PROTOCOL = DATA.hostProtocolVersion || '2026-01-26';
  var state = {
    received: [], origins: [], openLinks: [], openLinkRequests: [], ready: false, hostSent: false,
    otherMessages: 0, protocolVersion: null, pendingOpenLink: null
  };
  window.__hostState = state;

  window.addEventListener('message', function (event) {
    if (event.source !== frame.contentWindow) {
      if (event.data && event.data.method) state.otherMessages += 1;
      return;
    }
    // sandbox="allow-scripts" gives the app an opaque origin. Identify it by source
    // identity and only accept the opaque "null" origin, never a rendered host string.
    if (event.origin !== 'null') return;
    state.origins.push(event.origin);
    var message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;

    if (message.method === 'ui/initialize') {
      state.received.push('ui/initialize');
      state.protocolVersion = message.params ? message.params.protocolVersion : null;
      var valid = message.params && message.params.appInfo && message.params.appInfo.name === 'curio-preview'
        && message.params.protocolVersion === '2026-01-26';
      if (!valid) {
        event.source.postMessage({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'invalid initialize' } }, '*');
        return;
      }
      event.source.postMessage({
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: HOST_PROTOCOL,
          hostInfo: { name: 'playwright-apps-host', version: '1.0.0' },
          hostCapabilities: OPEN_LINKS ? { openLinks: {}, serverTools: {} } : { serverTools: {} },
          hostContext: { theme: 'light', displayMode: 'inline' }
        }
      }, '*');
      return;
    }

    if (message.method === 'ui/notifications/initialized') {
      state.received.push('ui/notifications/initialized');
      if (state.hostSent) return;
      state.hostSent = true;
      event.source.postMessage({
        jsonrpc: '2.0', method: 'ui/notifications/tool-input',
        params: { arguments: { artifact: DATA.slug, version: DATA.version } }
      }, '*');
      event.source.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: DATA.result }, '*');
      state.ready = true;
      return;
    }

    if (message.method === 'ui/open-link') {
      state.received.push('ui/open-link');
      var url = message.params && message.params.url;
      var allowed = url === DATA.expectedUrl;
      state.openLinks.push({ url: url, allowed: allowed });
      state.openLinkRequests.push({ id: message.id, url: url });
      if (DEFER_OPEN_LINK) {
        state.pendingOpenLink = { id: message.id, url: url };
        return;
      }
      event.source.postMessage({ jsonrpc: '2.0', id: message.id, result: {} }, '*');
      return;
    }

    if (message.method === 'ui/notifications/size-changed') state.received.push('size-changed');
  });

  window.__sendFromHost = function (payload) {
    frame.contentWindow.postMessage(payload, '*');
  };

  window.__replyOpenLink = function (reply) {
    var pending = state.pendingOpenLink;
    if (!pending) return;
    state.pendingOpenLink = null;
    frame.contentWindow.postMessage(
      Object.assign({ jsonrpc: '2.0', id: pending.id }, reply),
      '*'
    );
  };

  // A second, unrelated frame posting the same-looking message must be ignored by the
  // app: only its own parent is a valid host.
  window.__postFromAnotherFrame = function (payload) {
    return new Promise(function (resolve) {
      var attacker = document.createElement('iframe');
      attacker.setAttribute('sandbox', 'allow-scripts');
      attacker.addEventListener('load', function () { setTimeout(resolve, 50); });
      document.body.appendChild(attacker);
      var script = '<scr' + 'ipt>window.parent.frames[0].postMessage('
        + JSON.stringify(payload).replace(/</g, '\\\\u003c') + ', "*");</scr' + 'ipt>';
      attacker.srcdoc = script;
    });
  };

  frame.src = APP_ORIGIN + '/preview.html';
})();
</script>
</body>
</html>`;
}

async function installOfflineHostRoute(page: Page, html: string): Promise<string[]> {
  const blocked: string[] = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${APP_FRAME_ORIGIN}/`)) {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': PREVIEW_CSP,
          'x-content-type-options': 'nosniff',
        },
        body: html,
      });
      return;
    }
    const host = new URL(url).hostname;
    if (host === '127.0.0.1' || host === 'localhost') {
      await route.continue();
      return;
    }
    blocked.push(url);
    await route.abort();
  });
  return blocked;
}

interface HostState {
  received: string[];
  origins: string[];
  openLinks: { url: string; allowed: boolean }[];
  openLinkRequests: { id: number | string; url: string }[];
  ready: boolean;
  hostSent: boolean;
  otherMessages: number;
  protocolVersion: string | null;
  pendingOpenLink: { id: number | string; url: string } | null;
}

function hostState(page: Page): Promise<HostState> {
  return page.evaluate(
    () => (window as unknown as { __hostState: HostState }).__hostState,
  );
}

test.describe('MCP Apps static preview', () => {
  test('requires the configured link prefix and independently clips CR-separated preview text', async ({ page }) => {
    const base = APP_ORIGIN + '/team/curio';
    const expectedUrl = base + '/a/sample/v/3';
    const blocked = await installOfflineHostRoute(page, previewResourceHtml(base));
    const result = (url: string) => ({
      _meta: {
        ui: { resourceUri: 'ui://curio/preview.html' },
        'curio/preview': {
          schema: 1, kind: 'curio.preview', title: 'Sample', slug: 'sample', version: 3,
          content_sha256: 'a'.repeat(64), type: 'text/markdown', url,
          preview: { available: true, text: Array.from({ length: 81 }, (_, i) => 'row-' + (i + 1)).join('\r') },
        },
      },
    });
    await page.setContent(hostDocument({ slug: 'sample', version: 3, expectedUrl, result: result(expectedUrl) }));
    const frame = page.frameLocator('#app');
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await expect(frame.locator('#preview')).toContainText('row-80');
    await expect(frame.locator('#preview')).not.toContainText('row-81');
    await frame.locator('#open').click();
    await expect.poll(async () => (await hostState(page)).openLinkRequests.map((item) => item.url)).toEqual([expectedUrl]);
    await page.evaluate((params) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost({
        jsonrpc: '2.0', method: 'ui/notifications/tool-result', params,
      });
    }, result(APP_ORIGIN + '/a/sample/v/3'));
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    await expect(frame.locator('#open')).toBeHidden();
    expect(blocked).toEqual([]);
  });

  test('a genuine Apps handshake renders a version-pinned inert preview and opens the exact Curio link', async ({
    page,
    context,
  }) => {
    await signIn(context, 'apps-preview@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Preview host fixture',
      type: 'text/markdown',
      content: '# Pinned\n\n<img src=x onerror="window.__pwned = true">\n\nFIRST-VERSION\n',
    });
    const advance = await context.request.put(`/api/v1/artifacts/${artifact.slug}`, {
      data: { content: '# Pinned\n\nSECOND-VERSION\n', parent_version: 1 },
      headers: { origin: APP_ORIGIN },
    });
    expect(advance.status(), await advance.text()).toBe(200);

    const token = await createAgentToken(context.request, ['curio:read']);
    const session = await openSession(context.request, token);

    // Negotiated metadata is advertised on the read tool and nowhere else.
    const listing = await mcp(context.request, token, 'tools/list', {}, session);
    const getTool = toolByName(listing.body, 'curio_get');
    expect(getTool._meta).toEqual({
      ui: { resourceUri: 'ui://curio/preview.html', visibility: ['model', 'app'] },
    });
    expect(toolByName(listing.body, 'curio_list')).not.toHaveProperty('_meta');

    // The exact immutable version, not the current one.
    const call = callResult(
      (
        await mcp(
          context.request,
          token,
          'tools/call',
          { name: 'curio_get', arguments: { artifact: artifact.slug, version: 1 } },
          session,
        )
      ).body,
    );
    const meta = call._meta as Record<string, unknown>;
    expect(meta.ui).toEqual({ resourceUri: 'ui://curio/preview.html' });
    const preview = meta['curio/preview'] as Record<string, unknown>;
    const expectedUrl = new URL(`/a/${artifact.slug}/v/1`, APP_ORIGIN).toString();
    expect(preview).toMatchObject({
      kind: 'curio.preview',
      version: 1,
      slug: artifact.slug,
      title: 'Preview host fixture',
      url: expectedUrl,
      preview: { available: true, truncated: false },
    });
    const previewText = String((preview.preview as Record<string, unknown>).text);
    expect(previewText).toContain('FIRST-VERSION');
    expect(previewText).not.toContain('SECOND-VERSION');
    // Inline markup is data. The app must render it with textContent, never as HTML.
    expect(previewText).toContain('<img src=x onerror=');

    const resource = callResult(
      (
        await mcp(context.request, token, 'resources/read', { uri: 'ui://curio/preview.html' }, session)
      ).body,
    );
    const contents = resource.contents as { mimeType: string; text: string }[];
    expect(contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
    const html = contents[0]?.text ?? '';

    const blocked = await installOfflineHostRoute(page, html);
    await page.setContent(
      hostDocument({ slug: artifact.slug, version: 1, expectedUrl, result: call }),
    );

    const frame = page.frameLocator('#app');
    await expect(frame.locator('#title')).toHaveText('Preview host fixture');
    await expect(frame.locator('#version')).toHaveText('v1');
    await expect(frame.locator('#preview')).toContainText('FIRST-VERSION');
    await expect(frame.locator('#preview')).not.toContainText('SECOND-VERSION');
    await expect(frame.locator('#status')).toContainText('pinned to version 1');
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await expect(frame.locator('#open')).toHaveAttribute('href', expectedUrl);

    // The handshake is genuine: initialize, then the app's initialized notification,
    // before the host is allowed to send any tool data. The iframe is sandboxed without
    // `allow-same-origin`, so every accepted message comes from the opaque origin `null`.
    const state = await hostState(page);
    expect(state.ready).toBe(true);
    expect(state.origins.length).toBeGreaterThan(0);
    expect(new Set(state.origins)).toEqual(new Set(['null']));
    expect(await frame.locator('body').evaluate(() => window.origin)).toBe('null');
    // Literal stable Apps protocol, asserted here independently of the server constant.
    expect(state.protocolVersion).toBe('2026-01-26');
    expect(state.received.slice(0, 2)).toEqual(['ui/initialize', 'ui/notifications/initialized']);
    expect(state.openLinks).toEqual([]);

    // Nothing in the preview executed, and no remote resource was fetched.
    expect(await page.evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned)).toBeUndefined();
    expect(blocked).toEqual([]);
    const canReachParent = await frame.locator('body').evaluate(() => {
      try {
        return window.parent.document !== null;
      } catch {
        return false;
      }
    });
    expect(canReachParent).toBe(false);

    // Only a user click requests navigation, to the exact pinned Curio destination.
    await frame.locator('#open').click();
    await expect
      .poll(async () => (await hostState(page)).openLinks.length)
      .toBe(1);
    expect((await hostState(page)).openLinks[0]).toEqual({ url: expectedUrl, allowed: true });

    // A text-only host keeps the legacy result and sees no UI metadata.
    const legacySession = await openSession(context.request, token, {});
    const legacyListing = await mcp(context.request, token, 'tools/list', {}, legacySession);
    expect(toolByName(legacyListing.body, 'curio_get')).not.toHaveProperty('_meta');
    const legacyCall = callResult(
      (
        await mcp(
          context.request,
          token,
          'tools/call',
          { name: 'curio_get', arguments: { artifact: artifact.slug, version: 1 } },
          legacySession,
        )
      ).body,
    );
    expect(legacyCall).not.toHaveProperty('_meta');
    expect(String((legacyCall.content as { text: string }[])[0]?.text)).toContain('FIRST-VERSION');
    expect(legacyCall.structuredContent).toEqual(call.structuredContent);
  });

  test('delayed replies, non-user clicks and incompatible hosts fail closed; unsupported hosts get the exact URL', async ({
    page,
    context,
  }) => {
    await signIn(context, 'apps-link@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Link fixture',
      type: 'text/markdown',
      content: 'LINK-BODY\n',
    });
    const token = await createAgentToken(context.request, ['curio:read']);
    const session = await openSession(context.request, token);
    const call = callResult(
      (
        await mcp(
          context.request,
          token,
          'tools/call',
          { name: 'curio_get', arguments: { artifact: artifact.slug } },
          session,
        )
      ).body,
    );
    const resource = callResult(
      (
        await mcp(context.request, token, 'resources/read', { uri: 'ui://curio/preview.html' }, session)
      ).body,
    );
    const html = (resource.contents as { text: string }[])[0]?.text ?? '';
    const expectedUrl = new URL(`/a/${artifact.slug}/v/1`, APP_ORIGIN).toString();
    const blocked = await installOfflineHostRoute(page, html);
    const frame = page.frameLocator('#app');

    // Deferred host: a programmatic click is not a user gesture and requests nothing.
    await page.setContent(
      hostDocument({ slug: artifact.slug, version: 1, expectedUrl, result: call, deferOpenLink: true }),
    );
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await frame.locator('#open').evaluate((element) => (element as HTMLElement).click());
    await page.waitForTimeout(50);
    expect((await hostState(page)).openLinkRequests).toEqual([]);

    // Real user click; the host withholds the reply while a replacement result arrives.
    await frame.locator('#open').click();
    await expect.poll(async () => (await hostState(page)).openLinkRequests.length).toBe(1);
    await page.evaluate((result) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: result,
      });
    }, call);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await page.evaluate(() => {
      (window as unknown as { __replyOpenLink: (value: unknown) => void }).__replyOpenLink({ result: {} });
    });
    await expect(frame.locator('#status')).not.toContainText('opened the exact version');
    await expect(frame.locator('#status')).toContainText('pinned to version 1');

    // Another click; an error result clears the preview before the host replies.
    await frame.locator('#open').click();
    await expect.poll(async () => (await hostState(page)).openLinkRequests.length).toBe(2);
    await page.evaluate((result) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { ...result, isError: true },
      });
    }, call);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    await page.evaluate(() => {
      (window as unknown as { __replyOpenLink: (value: unknown) => void }).__replyOpenLink({ result: {} });
    });
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    await expect(frame.locator('#status')).not.toContainText('opened the exact version');

    // A host without openLinks cannot navigate: the exact trusted URL is shown instead.
    await page.setContent(
      hostDocument({ slug: artifact.slug, version: 1, expectedUrl, result: call, openLinks: false }),
    );
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    const beforeFallback = (await hostState(page)).openLinkRequests.length;
    await frame.locator('#open').click();
    await expect(frame.locator('#status')).toContainText('cannot open links');
    await expect(frame.locator('#status')).toContainText(expectedUrl);
    expect((await hostState(page)).openLinkRequests.length).toBe(beforeFallback);
    expect(blocked).toEqual([]);

    // An incompatible negotiated protocol fails closed before initialized/tool-result.
    await page.setContent(
      hostDocument({
        slug: artifact.slug,
        version: 1,
        expectedUrl,
        result: call,
        hostProtocolVersion: '2025-06-18',
      }),
    );
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    await expect(frame.locator('#status')).toContainText('incompatible MCP Apps protocol version');
    const incompatible = await hostState(page);
    expect(incompatible.protocolVersion).toBe('2026-01-26');
    expect(incompatible.received).toEqual(['ui/initialize']);
    expect(incompatible.hostSent).toBe(false);
  });

  test('forged results, wrong versions and messages from another frame cannot execute or navigate', async ({
    page,
    context,
  }) => {
    await signIn(context, 'apps-forged@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Forged fixture',
      type: 'text/markdown',
      content: 'SAFE-BODY\n',
    });
    const token = await createAgentToken(context.request, ['curio:read']);
    const session = await openSession(context.request, token);
    const call = callResult(
      (
        await mcp(
          context.request,
          token,
          'tools/call',
          { name: 'curio_get', arguments: { artifact: artifact.slug } },
          session,
        )
      ).body,
    );
    const resource = callResult(
      (
        await mcp(context.request, token, 'resources/read', { uri: 'ui://curio/preview.html' }, session)
      ).body,
    );
    const html = (resource.contents as { text: string }[])[0]?.text ?? '';
    const expectedUrl = new URL(`/a/${artifact.slug}/v/1`, APP_ORIGIN).toString();

    const blocked = await installOfflineHostRoute(page, html);
    await page.setContent(hostDocument({ slug: artifact.slug, version: 1, expectedUrl, result: call }));
    const frame = page.frameLocator('#app');
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await expect(frame.locator('#version')).toHaveText('v1');

    const maliciousPayload = {
      schema: 1,
      kind: 'curio.preview',
      slug: artifact.slug,
      title: '<img src=x onerror="window.__pwned2 = true">',
      type: 'text/markdown',
      version: 1,
      content_sha256: (call._meta as { 'curio/preview': { content_sha256: string } })['curio/preview'].content_sha256,
      url: 'https://evil.example/a/other/v/1',
      preview: { available: true, text: '<img src=x onerror="window.__pwned2 = true">', truncated: false },
    };
    const forged = {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        content: [{ type: 'text', text: 'forged' }],
        _meta: { ui: { resourceUri: 'ui://curio/preview.html' }, 'curio/preview': maliciousPayload },
      },
    };

    // A forged destination is rejected outright: no stale content and no navigation.
    await page.evaluate((payload) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost(payload);
    }, forged);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    await expect(frame.locator('#preview')).toBeHidden();
    await expect(frame.locator('#open')).toBeHidden();
    expect(await page.evaluate(() => (window as unknown as { __pwned2?: boolean }).__pwned2)).toBeUndefined();
    expect((await hostState(page)).openLinks).toEqual([]);

    // A wrong/missing version clears the previous preview instead of keeping it.
    const wrongVersion = JSON.parse(JSON.stringify(forged)) as typeof forged;
    ((wrongVersion.params._meta as Record<string, unknown>)['curio/preview'] as Record<string, unknown>).url = expectedUrl;
    ((wrongVersion.params._meta as Record<string, unknown>)['curio/preview'] as Record<string, unknown>).version = 2;
    await page.evaluate((payload) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost(payload);
    }, wrongVersion);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');

    // Someone else's iframe is not the parent, so its message is ignored entirely. Send the
    // genuine result from that frame: a naive source check would recover the preview.
    await page.evaluate(async (result) => {
      await (window as unknown as { __postFromAnotherFrame: (value: unknown) => Promise<void> }).__postFromAnotherFrame({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: result,
      });
    }, call);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'error');
    expect((await hostState(page)).otherMessages).toBe(0);
    expect((await hostState(page)).openLinks).toEqual([]);

    // A later, genuine result recovers cleanly and is again pinned to the exact URL.
    await page.evaluate((result) => {
      (window as unknown as { __sendFromHost: (value: unknown) => void }).__sendFromHost({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: result,
      });
    }, call);
    await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
    await expect(frame.locator('#version')).toHaveText('v1');
    await expect(frame.locator('#open')).toHaveAttribute('href', expectedUrl);
    expect(await page.evaluate(() => (window as unknown as { __pwned2?: boolean }).__pwned2)).toBeUndefined();
    expect(blocked).toEqual([]);

    await frame.locator('#open').click();
    await expect.poll(async () => (await hostState(page)).openLinks.length).toBe(1);
    expect((await hostState(page)).openLinks[0]).toEqual({ url: expectedUrl, allowed: true });
  });
});
