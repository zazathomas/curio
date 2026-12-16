import { expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3210);
export const APP_ORIGIN = `http://127.0.0.1:${PORT}`;
export const RENDER_ORIGIN = `http://localhost:${PORT}`;

/** Sign in through the real local-mode endpoint; cookies persist in the browser context. */
export async function signIn(context: BrowserContext, email: string, origin = APP_ORIGIN): Promise<void> {
  const response = await context.request.post('/auth/local-login', {
    data: { email },
    headers: { origin },
  });
  expect(response.ok(), `local-login failed: ${response.status()}`).toBeTruthy();
}

export async function createArtifact(
  request: APIRequestContext,
  body: Record<string, unknown>,
  origin = APP_ORIGIN,
): Promise<{ slug: string; version: number }> {
  const response = await request.post('/api/v1/artifacts', {
    data: body,
    headers: { origin },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { slug: string; version: number };
}

export async function createAgentToken(
  request: APIRequestContext,
  scopes: string[],
): Promise<string> {
  const response = await request.post('/api/v1/tokens', {
    data: { name: 'e2e token', scopes },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  const body = (await response.json()) as { token: string };
  return body.token;
}

/** Create an API token bound to the current browser session's user. */
export async function tokenFor(
  source: Pick<Page, 'request'> | Pick<BrowserContext, 'request'>,
  scopes: string[],
  name = 'e2e token',
): Promise<string> {
  const response = await source.request.post('/api/v1/tokens', {
    data: { name, scopes },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** Minimal MCP client (initialize + tools/call) for agent-side assertions. */
export function mcpClient(baseUrl: string, token: string) {
  let sessionId: string | null = null;
  let nextId = 0;
  return {
    async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      nextId += 1;
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }),
      });
      const newSession = response.headers.get('mcp-session-id');
      if (newSession) sessionId = newSession;
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as { result?: Record<string, unknown>; error?: unknown }) : {};
      if (parsed.error) throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
      return parsed.result ?? {};
    },
    async init(clientName = 'playwright'): Promise<void> {
      await this.call('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' },
      });
      await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
    },
  };
}

/** Block every non-local request so offline rendering is provable (RD-4). */
export async function blockExternal(page: Page, blocked: string[]): Promise<void> {
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    const host = new URL(url).hostname;
    if (host === '127.0.0.1' || host === 'localhost') {
      await route.continue();
      return;
    }
    blocked.push(url);
    await route.abort();
  });
}

export async function openArtifact(page: Page, slug: string): Promise<void> {
  await page.goto(`/a/${slug}`);
  await expect(page.getByTestId('artifact-frame')).toBeVisible();
}

/**
 * Open the artifact workspace's single More menu. Both triggers (the title chevron and the
 * ellipsis) open the same menu root; the ellipsis is stable at every width.
 */
export async function openArtifactMenu(page: Page): Promise<void> {
  await page.getByTestId('artifact-more-menu').click();
  await expect(page.getByRole('menu')).toBeVisible();
}

/** Open the rail user menu (Settings, theme, palette, sign-out) on desktop or in the drawer. */
export async function openAccountMenu(page: Page): Promise<void> {
  await page.getByTestId('nav-account').click();
  await expect(page.getByRole('menu')).toBeVisible();
}

/**
 * The workspace's single More menu carries the secondary state (live-version badge, checks,
 * comments, export). Wait for `testId` to appear inside it — opening the menu on each poll —
 * and leave the menu open on the located row.
 */
export async function expectArtifactMenuEntry(
  page: Page,
  testId: string,
  timeout = 10_000,
): Promise<Locator> {
  const menu = page.getByRole('menu');
  const trigger = page.getByTestId('artifact-more-menu');
  await expect
    .poll(async () => {
      if (!(await menu.isVisible().catch(() => false))) await trigger.click();
      return page.getByTestId(testId).isVisible().catch(() => false);
    }, { timeout })
    .toBe(true);
  return page.getByTestId(testId);
}

/** Close the More menu when a test only needed to inspect one of its rows. */
export async function closeArtifactMenu(page: Page): Promise<void> {
  if (await page.getByRole('menu').isVisible().catch(() => false)) await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
}

/** Open the artifact More menu and select one of its rows (grouped actions live there). */
export async function clickArtifactMenuItem(page: Page, testId: string): Promise<void> {
  await openArtifactMenu(page);
  await page.getByTestId(testId).click();
  await expect(page.getByRole('menu')).toBeHidden();
}

/** True when the sandboxed frame can reach its parent document (must always be false). */
export async function frameCanReachParent(page: Page): Promise<boolean> {
  const frame = page.frameLocator('[data-testid="artifact-frame"]');
  return frame.locator('body').evaluate(() => {
    try {
      const parentDocument = window.parent.document;
      return parentDocument !== null;
    } catch {
      return false;
    }
  });
}

/**
 * Read the sandbox document's cookie jar. Returns '' when the browser refuses the read
 * entirely (a sandboxed document without `allow-same-origin` throws SecurityError), which
 * is the expected outcome — the sandbox can never see the viewer's session.
 */
export async function frameCookie(page: Page): Promise<string> {
  const frame = page.frameLocator('[data-testid="artifact-frame"]');
  return frame.locator('body').evaluate(() => {
    try {
      return document.cookie;
    } catch {
      return '';
    }
  });
}
