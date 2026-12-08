import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';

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
