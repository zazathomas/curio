import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, openArtifact, signIn } from './helpers';

/**
 * Phase 3 Milestone 18: `window.curio.connectors.call` with per-action viewer consent
 * (RT-7). The mock MCP connector is served in-process by `e2e/server.ts`.
 */

const MCP_URL = `http://127.0.0.1:${Number(new URL(APP_ORIGIN).port) + 2}/mcp`;

const CONNECTOR_HTML = `<div id="out">waiting</div>
<script>
(function () {
  window.addEventListener('curio:ready', async function () {
    var out = document.getElementById('out');
    if (!window.curio || !window.curio.connectors) { out.textContent = 'no-connectors'; return; }
    try {
      var result = await window.curio.connectors.call('e2e/echo', { message: 'hello connector' });
      out.textContent = 'ok:' + JSON.stringify(result);
    } catch (error) {
      out.textContent = 'error:' + (error && error.message ? error.message : String(error));
    }
  }, { once: true });
})();
</script>`;

const UNDECLARED_HTML = `<div id="out">waiting</div>
<script>
(function () {
  window.addEventListener('curio:ready', async function () {
    var out = document.getElementById('out');
    try {
      await window.curio.connectors.call('e2e/delete_everything', {});
      out.textContent = 'unexpected-success';
    } catch (error) {
      out.textContent = 'error:' + (error && error.message ? error.message : String(error));
    }
  }, { once: true });
})();
</script>`;

async function frameText(page: Page, expected: string | RegExp): Promise<void> {
  const out = page.frameLocator('[data-testid="artifact-frame"]').locator('#out');
  await expect(out).toHaveText(expected, { timeout: 15_000 });
}

test.describe('view-time MCP connectors (RT-7)', () => {
  test('asks for per-action consent, denies cleanly, and executes on Allow', async ({ context, page }) => {
    // Operator registers the connector; artifacts may only use its allowlisted tools.
    await signIn(context, 'operator@example.com');
    const created = await context.request.post('/api/v1/admin/connectors', {
      headers: { origin: APP_ORIGIN },
      data: { name: 'e2e', url: MCP_URL, auth_kind: 'none', allowed_tools: ['echo'] },
    });
    expect(created.status(), await created.text()).toBe(201);

    const artifact = await createArtifact(context.request, {
      title: 'Connector demo',
      type: 'text/html',
      content: CONNECTOR_HTML,
      capabilities: ['connectors'],
      connector_tools: ['e2e/echo'],
    });
    await openArtifact(page, artifact.slug);

    const consent = page.getByTestId('connector-consent');
    await expect(consent).toBeVisible();
    await expect(page.getByTestId('connector-consent-tool')).toHaveText('e2e/echo');
    await expect(consent).toContainText('hello connector');
    await page.getByTestId('connector-consent-deny').click();
    await frameText(page, /^error:.*denied this connector call/);

    // Allow executes against the mock MCP server and returns the structured result.
    await page.reload();
    await expect(page.getByTestId('connector-consent')).toBeVisible();
    await page.getByTestId('connector-consent-allow').click();
    await frameText(page, 'ok:{"connector":"e2e","tool":"echo","result":{"echoed":"hello connector"}}');
  });

  test('refuses a tool the artifact did not declare', async ({ context, page }) => {
    await signIn(context, 'connector-undeclared@example.com');
    await context.request.post('/api/v1/admin/connectors', {
      headers: { origin: APP_ORIGIN },
      data: { name: 'e2e', url: MCP_URL, auth_kind: 'none', allowed_tools: ['echo', 'delete_everything'] },
    });
    const artifact = await createArtifact(context.request, {
      title: 'Undeclared connector tool',
      type: 'text/html',
      content: UNDECLARED_HTML,
      capabilities: ['connectors'],
      connector_tools: ['e2e/echo'],
    });
    await openArtifact(page, artifact.slug);
    await expect(page.getByTestId('connector-consent')).toBeVisible();
    await page.getByTestId('connector-consent-allow').click();
    await frameText(page, /^error:connector_tool_undeclared/);
  });
});
