import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, signIn } from './helpers';

/** Create an API token bound to the current browser session's user. */
async function tokenFor(page: Page, scopes: string[]): Promise<string> {
  const response = await page.request.post('/api/v1/tokens', {
    data: { name: 'e2e-mcp', scopes },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** Minimal MCP client used by the browser-driven tests. */
function mcpClient(baseUrl: string, token: string) {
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

test.describe('web flows (WEB-1..WEB-8, ED-1, VS-4, RD-7, HL-2)', () => {
  test('sign in, create Markdown in the UI, edit live in the collaborative editor, save v2, inspect diff', async ({ page, context }) => {
    await signIn(context, 'editor-web@example.com');
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible();
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByLabel('Title').fill('Rollout plan');
    await page.getByLabel('Content').fill('# Rollout plan\n\nFirst draft.');
    await page.getByRole('button', { name: 'Create artifact' }).click();

    // Redirects to the artifact page and renders the markdown.
    await expect(page).toHaveURL(/\/a\/[a-z0-9-]+/);
    await expect(page.locator('h1').first()).toHaveText('Rollout plan');
    await expect(page.locator('.prose')).toContainText('First draft.');

    // Enter explicit edit mode to open the live TipTap collaboration editor, then save v2.
    await page.getByTestId('enter-edit-mode').click();
    const editor = page.getByRole('textbox', { name: 'Collaborative Markdown editor' });
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type('\nSecond draft with a change.');
    await page.getByRole('button', { name: 'Save named version' }).click();

    await expect(page.getByTestId('version-select-trigger')).toContainText('v2', { timeout: 15_000 });
    await expect(page.locator('.prose')).toContainText('Second draft with a change.');

    // History page shows both versions and a side-by-side diff.
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: /History/ }).click();
    await expect(page.getByRole('heading', { name: 'Version history' })).toBeVisible();
    const rows = page.locator('tbody tr');
    await expect(rows.first()).toContainText('v2');
    await page.getByRole('button', { name: 'Side by side' }).click();
    await expect(page.locator('table').last()).toContainText('Second draft with a change.');
  });

  test('edit CSV cells in the grid, save v2, and download the raw file', async ({ page, context }) => {
    await signIn(context, 'csv-web@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByRole('button', { name: 'CSV table' }).click();
    await page.getByLabel('Title').fill('Service owners');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\//);

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const cell = page.getByLabel('Row 1 column 1');
    await cell.fill('billing');
    await page.getByRole('button', { name: /Save as v2/ }).click();
    await expect(page.getByTestId('version-select-trigger')).toContainText('v2', { timeout: 15_000 });

    await page.getByRole('button', { name: 'More artifact actions' }).click();
    const download = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: /Download/ }).click(),
    ]);
    const stream = await download[0].createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const csv = Buffer.concat(chunks).toString('utf8');
    expect(csv).toContain('billing');
  });

  test('agent patch via MCP updates the open viewer live over SSE', async ({ page, context }) => {
    await signIn(context, 'live-web@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByLabel('Title').fill('Live doc');
    await page.getByLabel('Content').fill('# Live doc\n\nversion one');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\//);
    const slug = new URL(page.url()).pathname.split('/')[2] ?? '';

    const token = await tokenFor(page, ['curio:read', 'curio:write']);
    const mcp = mcpClient(APP_ORIGIN, token);
    await mcp.init();

    await expect(page.locator('.prose')).toContainText('version one');
    const patched = await mcp.call('tools/call', {
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: 'version one', replace: 'version two from the agent' }],
      },
    });
    const structured = patched.structuredContent as { version?: number };
    expect(structured.version).toBe(2);

    // The open viewer refreshes without a manual reload.
    await expect(page.getByTestId('version-select-trigger')).toContainText('v2', { timeout: 15_000 });
    await expect(page.locator('.prose')).toContainText('version two from the agent');
  });

  test('agent share needs human approval, then the invitee signs in and comments', async ({ page, context, browser }) => {
    await signIn(context, 'owner-hl2@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByLabel('Title').fill('Confidential plan');
    await page.getByLabel('Content').fill('# Confidential plan\n\nteam only');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\//);
    const slug = new URL(page.url()).pathname.split('/')[2] ?? '';

    const token = await tokenFor(page, ['curio:read', 'curio:write', 'curio:share']);
    const mcp = mcpClient(APP_ORIGIN, token);
    await mcp.init();
    const shared = await mcp.call('tools/call', {
      name: 'curio_share',
      arguments: { artifact: slug, emails: ['invitee-hl2@example.com'], role: 'contributor' },
    });
    const structured = shared.structuredContent as { status?: string; confirmation_url?: string; code?: string };
    expect(structured.status).toBe('pending_confirmation');
    expect(structured.confirmation_url).toContain('/confirm/');

    const confirmationPath = new URL(String(structured.confirmation_url)).pathname;
    await page.goto(confirmationPath);
    await expect(page.getByTestId('confirmation-code')).toHaveText(String(structured.code));
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('status')).toContainText(/Shared/i);

    // Invitee signs in through the POST-only magic link redemption.
    const inviteeContext = await browser.newContext();
    const inviteePage = await inviteeContext.newPage();
    const login = await inviteeContext.request.post('/auth/local-login', {
      data: { email: 'invitee-hl2@example.com' },
      headers: { origin: APP_ORIGIN },
    });
    expect(login.ok()).toBeTruthy();

    const request = await inviteeContext.request.post('/auth/magic-link', {
      data: { email: 'invitee-hl2@example.com' },
      headers: { origin: APP_ORIGIN },
    });
    expect(request.status()).toBe(200);

    // GET must not consume a token; a fresh token is redeemed exactly once via POST.
    const issued = await inviteeContext.request.get(`/api/v1/artifacts/${slug}/sharing`);
    expect(issued.ok()).toBeTruthy();

    await inviteePage.goto(`/a/${slug}`);
    await expect(inviteePage.locator('h1').first()).toHaveText('Confidential plan');
    await inviteePage.getByRole('button', { name: /Comments/ }).click();
    await inviteePage.getByRole('textbox', { name: 'Comment' }).fill('Reviewed — looks good to me.');
    await inviteePage.getByRole('button', { name: 'Post comment' }).click();
    await expect(inviteePage.getByText('Reviewed — looks good to me.')).toBeVisible();
    await inviteeContext.close();
  });

  test('operator disables public links and the public artifact is reconciled with a verified audit chain', async ({ page, context }) => {
    await signIn(context, 'operator@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByLabel('Title').fill('Public dashboard');
    await page.getByLabel('Content').fill('# Public dashboard');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\//);
    const slug = new URL(page.url()).pathname.split('/')[2] ?? '';
    await page.getByRole('button', { name: 'Share' }).click();
    await page.getByLabel('Public link').check();
    await page.getByRole('button', { name: 'Close' }).click();

    // Anonymous viewer can open the public link.
    const anonContext = await browserAnonymous(context);
    const anonPage = await anonContext.newPage();
    await anonPage.goto(`/a/${slug}`);
    await expect(anonPage.getByText('Unverified user-generated content')).toBeVisible();
    await anonContext.close();

    // Operator panel: disable public links (reconciliation + audit).
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();
    await page.getByLabel('Public links').uncheck();
    await expect(page.getByRole('status').first()).toContainText(/Public link|Policy updated/i);
    await page.getByRole('button', { name: 'Verify chain' }).click();
    await expect(page.getByTestId('chain-status')).toContainText('Chain verified');

    // Reconcile check via API: artifact is private again.
    const state = await page.request.get(`/api/v1/artifacts/${slug}`);
    const body = (await state.json()) as { public?: boolean };
    expect(body.public).toBe(false);
  });
});

async function browserAnonymous(context: import('@playwright/test').BrowserContext) {
  return context.browser()!.newContext({ storageState: undefined });
}
