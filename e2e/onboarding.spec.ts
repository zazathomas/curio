import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { APP_ORIGIN, blockExternal, createArtifact, RENDER_ORIGIN, signIn } from './helpers';
import { HttpMcpClient } from './phase3-clients';

/** Local OAuth client with real browser consent and PKCE. Never follow the loopback redirect. */
async function authorize(request: APIRequestContext) {
  const redirect_uri = 'http://127.0.0.1:43711/callback';
  const registered = await request.post('/oauth/register', {
    data: { client_name: 'Setup test', redirect_uris: [redirect_uri] },
  });
  expect(registered.status()).toBe(201);
  const { client_id } = await registered.json() as { client_id: string };
  const code_verifier = randomBytes(48).toString('base64url');
  const response = await request.post('/oauth/authorize', {
    maxRedirects: 0,
    headers: { origin: APP_ORIGIN },
    data: {
      client_id, redirect_uri, response_type: 'code', decision: 'approve', scope: 'curio:read curio:write',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
    },
  });
  expect(response.status()).toBe(303);
  const code = new URL(response.headers().location!).searchParams.get('code');
  const exchange = await request.post('/oauth/token', {
    data: { client_id, redirect_uri, grant_type: 'authorization_code', code, code_verifier },
  });
  expect(exchange.ok()).toBe(true);
  return (await exchange.json() as { access_token: string }).access_token;
}

test('setup requires a live MCP request before it reports a connected agent, then finds the first agent publication', async ({ page, context }) => {
  await signIn(context, 'setup-oauth@example.com');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP_ORIGIN });
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  await expect(guide.getByText('Waiting for an MCP check.')).toBeVisible();
  await guide.getByRole('radio', { name: 'Codex' }).check();
  await guide.getByRole('button', { name: 'Copy run in your terminal' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`codex mcp add curio --url ${APP_ORIGIN}/mcp`);
  await expect(guide).toContainText('codex mcp login curio');
  await expect(guide).toContainText('npx skills add zazathomas/curio --skill curio --agent codex');
  const host = new HttpMcpClient(context.request, await authorize(context.request), 'setup-test');
  // OAuth consent alone is not a connection: the guide keeps waiting and step 1 stays unticked.
  await guide.getByRole('button', { name: 'Check again' }).click();
  await expect(guide).toContainText('OAuth authorized, waiting for the first MCP request.');
  await expect(guide).toContainText('Publishing access not checked.');
  await expect(guide.getByRole('button', { name: 'Done: Connect an agent' })).toHaveCount(0);
  try {
    // The initialize handshake is live agent traffic, so a manual check sees it at once.
    await host.initialize();
    await guide.getByRole('button', { name: 'Check again' }).click();
    await expect(guide).toContainText('MCP verified via OAuth');
    await expect(guide).toContainText('Curio permits new artifacts');
    await expect(guide.getByRole('button', { name: 'Done: Connect an agent' })).toBeVisible();
    await guide.getByRole('button', { name: 'Continue to publishing' }).click();
    await expect(guide).toContainText('curio_create');
    await host.callTool('curio_create', { title: 'First publication', type: 'text/markdown', content: '# Test' });
    // "Check for artifacts" queries Owned directly, ticks publishing and advances to review.
    await guide.getByRole('button', { name: 'Check for artifacts' }).click();
    await expect(guide.getByRole('button', { name: 'Done: Publish your first artifact' })).toBeVisible();
    await expect(guide).toContainText('Found “First publication”.');
    await expect(guide.getByRole('link', { name: /First publication/ })).toBeVisible();
    await expect(guide).toContainText('curio_propose');
  } finally {
    await host.close();
  }
});

test('Cursor, VS Code and Gemini CLI setup snippets, saved choice and narrow layouts', async ({ page, context }) => {
  await signIn(context, 'setup-more-hosts@example.com');
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  for (const name of ['Claude Code', 'Codex', 'pi', 'opencode', 'Cursor', 'VS Code (Copilot)', 'Gemini CLI']) {
    await expect(guide.getByRole('radio', { name, exact: true })).toBeVisible();
  }
  await guide.getByRole('radio', { name: 'Cursor', exact: true }).check();
  await expect(guide).toContainText(`"url": "${APP_ORIGIN}/mcp"`);
  await expect(guide).toContainText('MCP settings');
  await expect(guide).toContainText('No verified skills CLI command is listed for this host.');
  await guide.getByRole('radio', { name: 'Cursor', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(guide.getByRole('radio', { name: 'VS Code (Copilot)', exact: true })).toBeChecked();
  await expect(guide).toContainText('"type": "http"');
  await expect(guide).toContainText('"tools": ["*"]');
  await expect(guide).toContainText('Chat: Open Customizations');
  await expect(guide).not.toContainText('"servers"');
  await guide.getByRole('radio', { name: 'Gemini CLI', exact: true }).check();
  await expect(guide).toContainText(`gemini mcp add --transport http -s user curio ${APP_ORIGIN}/mcp`);
  await expect(guide).toContainText('/mcp auth curio');
  await page.reload();
  await expect(guide.getByRole('radio', { name: 'Gemini CLI', exact: true })).toBeChecked();

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 760 });
    await page.reload();
    for (const name of ['Cursor', 'VS Code (Copilot)', 'Gemini CLI']) {
      await guide.getByRole('radio', { name, exact: true }).check();
      const layout = await guide.evaluate((el) => {
        const labels = [...el.querySelectorAll('label')].filter((label) => label.querySelector('input[type="radio"]'));
        return {
          fits: el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth,
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          labelsInside: labels.every((label) => label.getBoundingClientRect().right <= innerWidth),
          labelsAtLeast44px: labels.every((label) => label.getBoundingClientRect().height >= 44),
          radioCount: labels.length,
        };
      });
      expect(layout).toEqual({ fits: true, documentFits: true, labelsInside: true, labelsAtLeast44px: true, radioCount: 11 });
    }
  }
});

test('web setup serves this build’s portable skill and separates manual confirmations', async ({ page, context }) => {
  await signIn(context, 'web-skill@example.com');
  const external: string[] = [];
  await blockExternal(page, external);
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  const manual = guide.getByRole('checkbox', { name: /I confirmed the skill/ });
  await guide.getByRole('radio', { name: 'Claude Web' }).check();
  await expect(guide).toContainText('cannot use your browser’s localhost');
  await expect(guide).toContainText('Automatic registration (DCR)');
  await expect(guide).toContainText(`${APP_ORIGIN}/mcp`);
  await expect(guide.getByRole('link', { name: /Claude Skills/ })).toHaveAttribute('href', 'https://claude.ai/customize/skills/yours');
  await expect(guide).toContainText('curio_whoami');
  await expect(manual).not.toBeChecked();
  for (const name of ['SKILL.md', 'curio.zip']) {
    const download = page.waitForEvent('download');
    await guide.getByRole('link', { name: `Download ${name}` }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(name);
    const bytes = await readFile(await file.path());
    const response = await context.request.get(`/skills/${name}`);
    expect(response.headers()['content-disposition']).toBe(`attachment; filename="${name}"`);
    expect(response.headers()['x-content-type-options']).toBe('nosniff');
    expect((await context.request.get(`${RENDER_ORIGIN}/skills/${name}`)).status()).toBe(404);
    if (name === 'SKILL.md') {
      expect(bytes.equals(await readFile('skills/curio/SKILL.md'))).toBe(true);
    } else {
      const { unzipSync } = createRequire(new URL('../apps/web/package.json', import.meta.url))('fflate');
      const files: Record<string, Uint8Array> = unzipSync(bytes);
      expect(Object.keys(files).sort()).toEqual(['curio/SKILL.md', 'curio/references/authoring.md', 'curio/references/operations.md', 'curio/references/setup.md']);
      for (const [path, content] of Object.entries(files)) {
        expect(Buffer.from(content).equals(await readFile(`skills/${path}`))).toBe(true);
      }
    }
  }
  await expect(manual).not.toBeChecked();
  await manual.check();
  await expect(guide).toContainText('Waiting for an MCP check.');
  await guide.getByRole('radio', { name: 'ChatGPT Web' }).check();
  await expect(manual).not.toBeChecked();
  await expect(guide.getByRole('link', { name: /ChatGPT Plugins/ }).first()).toHaveAttribute('href', 'https://chatgpt.com/plugins');
  await expect(guide).toContainText('Create as a plugin');
  await expect(guide).toContainText('Upload from your computer');
  await expect(guide).not.toContainText('npx');
  await page.reload();
  await expect(guide.getByRole('radio', { name: 'ChatGPT Web' })).toBeChecked();
  await guide.getByRole('radio', { name: 'Claude Web' }).check();
  await expect(manual).toBeChecked();
  await signIn(context, 'web-skill-second@example.com');
  await page.goto('/');
  await guide.getByRole('radio', { name: 'Claude Web' }).check();
  await expect(manual).not.toBeChecked();
  expect(external).toEqual([]);
});

test('a browser-only user can review a private sample, invite explicitly and finish', async ({ page, context }) => {
  await signIn(context, 'setup-sample@example.com');
  const external: string[] = [];
  await blockExternal(page, external);
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  await guide.getByRole('button', { name: 'Continue without an agent' }).click();
  await guide.getByRole('button', { name: 'Create private sample' }).click();
  const link = guide.getByRole('link', { name: /Release brief · Sample · v1/ });
  await expect(link).toBeVisible();
  const path = await link.getAttribute('href');
  const sharing = await context.request.get(`/api/v1/artifacts/${path!.split('/').pop()}/sharing`);
  expect(await sharing.json()).toMatchObject({ public: false, grants: [] });
  await guide.getByRole('link', { name: 'Open proposals' }).click();
  await expect(page.getByTestId('proposals-drawer')).toContainText('Add a release readiness check');
  // Opening proposals ticks step 3 at once and the tick survives navigating back to the guide.
  await page.goBack();
  await expect(guide.getByRole('button', { name: 'Done: Review a change' })).toBeVisible();
  await guide.getByRole('link', { name: 'Open proposals' }).click();
  await expect(page.getByTestId('proposals-drawer')).toContainText('Add a release readiness check');
  const merged = page.waitForResponse((r) => r.url().endsWith('/merge') && r.request().method() === 'POST');
  await page.getByTestId('proposal-accept').click();
  expect((await merged).ok()).toBe(true);
  await page.goto('/');
  await expect(guide).toContainText('A review decision was recorded.');
  await expect(guide).toContainText('Release brief · Sample · v2');
  await guide.getByRole('button', { name: 'Continue to sharing' }).click();
  await guide.getByRole('link', { name: 'Open sharing' }).click();
  // Opening sharing ticks step 4 at once and the tick survives navigating back to the guide.
  await page.goBack();
  await expect(guide.getByRole('button', { name: 'Done: Invite a teammate' })).toBeVisible();
  await guide.getByRole('link', { name: 'Open sharing' }).click();
  await page.getByLabel('Invite by email').fill('setup-reader@example.com');
  await page.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByText('setup-reader@example.com', { exact: true })).toBeVisible();
  await page.goto('/');
  await guide.getByRole('button', { name: 'Done: Invite a teammate' }).click();
  await guide.getByRole('button', { name: 'Finish guide' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Getting started' })).toHaveAttribute('aria-expanded', 'false');
  expect(external).toEqual([]);
});

test('an interrupted proposal does not republish the sample or mark a review complete', async ({ page, context }) => {
  await signIn(context, 'setup-interrupted@example.com');
  await page.route('**/api/v1/artifacts/*/proposals', (route) =>
    route.request().method() === 'POST' ? route.abort() : route.continue());
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  await guide.getByRole('button', { name: 'Continue without an agent' }).click();
  await guide.getByRole('button', { name: 'Create private sample' }).click();
  await expect(guide.getByRole('alert')).toContainText('Your sample was saved');
  await expect(guide.getByRole('link', { name: /Release brief · Sample · v1/ })).toBeVisible();
  await expect(guide.getByRole('button', { name: 'Done: Review a change' })).toHaveCount(0);
  await page.reload();
  await expect(guide.getByRole('link', { name: /Release brief · Sample · v1/ })).toBeVisible();
  const owned = await context.request.get('/api/v1/artifacts?scope=mine');
  expect((await owned.json()).artifacts).toHaveLength(1);
});

test('guide is scoped to this account and unfiltered Owned, with mobile and clipboard fallback', async ({ page, context }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await signIn(context, 'setup-dismiss@example.com');
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await page.goto('/');
  const guide = page.getByRole('region', { name: 'Getting started' });
  await guide.getByRole('radio', { name: 'Stdio host' }).check();
  await expect(guide).toContainText('CURIO_TOKEN');
  await expect(guide).toContainText('curio-mcp@1.0.1');
  await guide.getByRole('button', { name: 'Copy for hosts using mcpservers json' }).click();
  await expect(guide).toContainText('copy it manually');
  expect(await guide.evaluate((el) => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: 'Hide guide' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Getting started' }).click();
  await expect(guide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(guide).toHaveCount(0);
  await page.getByLabel('Search artifacts').fill('filtered');
  await expect(page.getByRole('button', { name: 'Getting started' })).toHaveCount(0);
  await page.goto('/?scope=shared');
  await expect(page.getByTestId('empty-state')).toBeVisible();
  await expect(guide).toHaveCount(0);
  await signIn(context, 'setup-existing@example.com');
  await createArtifact(context.request, { title: 'Existing', type: 'text/plain', content: 'hello' });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Getting started' })).toHaveAttribute('aria-expanded', 'false');
  await signIn(context, 'setup-new@example.com');
  await page.goto('/');
  await expect(guide).toBeVisible();
});
