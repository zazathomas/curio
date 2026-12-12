/**
 * Offline MCP Apps browser hosts for the Phase 3 release flow.
 *
 * The harness is a genuine (if deliberately small) MCP Apps host: it serves the server's
 * fixed `ui://curio/preview.html` document from a separate test origin, negotiates
 * `ui/initialize` → `ui/notifications/initialized` and only then forwards the exact tool
 * result. It records the handshake and the user-initiated `ui/open-link` destination, and
 * every non-local request is aborted so rendering is provably offline (RD-4).
 *
 * The transport is not part of this module: both the Streamable HTTP and spawned stdio
 * client from `phase3-clients.ts` supply the app document and result as real MCP messages.
 * Manual GUI acceptance in Claude Desktop and VS Code Copilot is tracked separately as a
 * product sign-off; these hosts prove the protocol/webview mechanics, not those GUIs.
 */

import type { FrameLocator, Page } from '@playwright/test';

export const APP_FRAME_ORIGIN = 'http://curio-app.test';
export const APP_PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export interface HostOptions {
  slug: string;
  version: number;
  expectedUrl: string;
  /** The exact `tools/call` result the app must render, including `_meta`. */
  result: unknown;
}

export interface HostOptionsWithHtml extends HostOptions {
  /** The trusted `text/html;profile=mcp-app` document read over the same MCP session. */
  appHtml: string;
}

interface HostState {
  received: string[];
  openLinks: { url: string; allowed: boolean }[];
  ready: boolean;
  hostSent: boolean;
  otherMessages: number;
  protocolVersion: string | null;
}

export interface MountedAppsHost {
  frame: FrameLocator;
  state: () => Promise<HostState>;
  /** Every request the host page blocked because it was not local. */
  blocked: string[];
  /** Read a global the trusted document must never set (for example `__pwned`). */
  pwned: (name?: string) => Promise<boolean>;
}

/** Serialize data for an inline host script without allowing a closing script tag. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function hostDocument(data: HostOptions): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Phase 3 MCP Apps host</title></head>
<body>
<iframe id="app" title="Curio preview" sandbox="allow-scripts allow-same-origin" style="width:480px;height:360px"></iframe>
<script>
(function () {
  'use strict';
  var DATA = ${inlineJson(data)};
  var APP_ORIGIN = ${inlineJson(APP_FRAME_ORIGIN)};
  var PROTOCOL_VERSION = '2026-01-26';
  var frame = document.getElementById('app');
  var state = {
    received: [], openLinks: [], ready: false, hostSent: false,
    otherMessages: 0, protocolVersion: null
  };
  window.__hostState = state;

  window.addEventListener('message', function (event) {
    if (event.source !== frame.contentWindow) {
      if (event.data && event.data.method) state.otherMessages += 1;
      return;
    }
    if (event.origin !== APP_ORIGIN) return;
    var message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;

    if (message.method === 'ui/initialize') {
      state.received.push('ui/initialize');
      state.protocolVersion = message.params ? message.params.protocolVersion : null;
      var valid = message.params && message.params.appInfo && message.params.appInfo.name === 'curio-preview'
        && message.params.protocolVersion === PROTOCOL_VERSION;
      if (!valid) {
        event.source.postMessage({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'invalid initialize' } }, '*');
        return;
      }
      event.source.postMessage({
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          hostInfo: { name: 'phase3-apps-host', version: '1.0.0' },
          hostCapabilities: { openLinks: {}, serverTools: {} },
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
      event.source.postMessage({ jsonrpc: '2.0', id: message.id, result: {} }, '*');
      return;
    }

    if (message.method === 'ui/notifications/size-changed') state.received.push('size-changed');
  });

  window.__sendFromHost = function (payload) {
    frame.contentWindow.postMessage(payload, '*');
  };

  frame.src = APP_ORIGIN + '/preview.html';
})();
</script>
</body>
</html>`;
}

/**
 * Serve the trusted app document at the test origin and abort every off-box request. Local
 * requests continue so the browser can reach the real Curio app for the human approval leg.
 */
export async function installOfflineHostRoute(page: Page, appHtml: string): Promise<string[]> {
  const blocked: string[] = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(`${APP_FRAME_ORIGIN}/`)) {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': APP_PREVIEW_CSP,
          'x-content-type-options': 'nosniff',
        },
        body: appHtml,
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

/** Replace the page document with the MCP Apps host; the route must already be installed. */
export async function mountAppsHost(
  page: Page,
  options: HostOptions,
  blocked: string[] = [],
): Promise<MountedAppsHost> {
  await page.setContent(hostDocument(options));
  return {
    frame: page.frameLocator('#app'),
    state: () => page.evaluate(() => (window as unknown as { __hostState: HostState }).__hostState),
    blocked,
    pwned: (name = '__pwned') =>
      page.evaluate((key) => Boolean((window as unknown as Record<string, unknown>)[key]), name),
  };
}

/** Install the offline route and mount a fresh host page. */
export async function openAppsHost(page: Page, options: HostOptionsWithHtml): Promise<MountedAppsHost> {
  const blocked = await installOfflineHostRoute(page, options.appHtml);
  return mountAppsHost(page, options, blocked);
}
