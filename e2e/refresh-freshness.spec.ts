import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Scheduled data freshness (M28): the artifact viewer explains how old a living dashboard's data
 * is against its refresh schedule — on-demand or every N seconds, the last successful refresh with
 * its absolute time, the outcome of the latest attempt (which never hides the previous success),
 * and an overdue state that only exists for scheduled refreshes. Anonymous public-link visitors
 * never learn anything about the schedule.
 */

const MCP_URL = `http://127.0.0.1:${Number(new URL(APP_ORIGIN).port) + 2}/mcp`;

const DASHBOARD_REACT = `
export default function App() {
  return <div data-testid="metric">dashboard</div>;
}
`;

/** E2E lowers the 15 s production refresh floor via E2E_REFRESH_RATE_LIMIT_MS (default 150 ms). */
const configuredRateLimit = Number(process.env.E2E_REFRESH_RATE_LIMIT_MS?.trim() || 150);
const RUN_RATE_LIMIT_MS =
  (Number.isFinite(configuredRateLimit) && configuredRateLimit > 0 ? configuredRateLimit : 150) + 50;

test.describe('scheduled data freshness in the artifact viewer', () => {
  test('explains on-demand and scheduled freshness, keeps the last success after a failure, and hides the schedule from anonymous visitors', async ({
    browser,
    context,
    page,
  }) => {
    await signIn(context, 'operator@example.com');

    const connectorRes = await context.request.post('/api/v1/admin/connectors', {
      headers: { origin: APP_ORIGIN },
      data: { name: 'e2e-freshness', url: MCP_URL, auth_kind: 'none', allowed_tools: ['echo'] },
    });
    expect(connectorRes.status(), await connectorRes.text()).toBe(201);

    const artifact = await createArtifact(context.request, {
      title: 'Freshness dashboard',
      type: 'application/vnd.curio.react',
      content: DASHBOARD_REACT,
      capabilities: ['connectors', 'storage'],
      connector_tools: ['e2e-freshness/echo'],
      storage_mode: 'shared',
    });

    const configure = (data: Record<string, unknown>): Promise<number> =>
      context.request
        .put(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/refresh`, { headers: { origin: APP_ORIGIN }, data })
        .then((response) => response.status());
    const runNow = (): Promise<number> =>
      context.request
        .post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/refresh/run`, { headers: { origin: APP_ORIGIN } })
        .then((response) => response.status());

    const onDemand = {
      connector_tool: 'e2e-freshness/echo',
      args: { message: 'fresh-1' },
      target_kind: 'storage_key',
      target_key: 'metrics',
      enabled: true,
    };
    expect(await configure({ ...onDemand, interval_seconds: 0 })).toBe(200);

    /** Load the page with the SSE stream connected, so later runs update the bar in place. */
    const open = async (): Promise<void> => {
      const sse = page.waitForResponse(
        (response) => response.url().includes(`/api/artifacts/${artifact.slug}/events`) && response.status() === 200,
      );
      await page.goto(`/a/${artifact.slug}`);
      await sse;
      await expect(page.getByTestId('artifact-frame')).toBeVisible();
      await expect(page.getByTestId('refresh-freshness')).toBeVisible();
    };

    // On demand: no expected interval, so nothing can be "late", and no success is invented.
    await open();
    const bar = page.getByTestId('refresh-freshness');
    await expect(page.getByTestId('refresh-pill')).toHaveText('NOT REFRESHED YET');
    await expect(page.getByTestId('refresh-cadence')).toContainText('Refreshes on demand');
    await expect(page.getByTestId('refresh-last-success')).toHaveText('Never refreshed.');
    await expect(page.getByTestId('refresh-note')).toHaveText('Waiting for the first manual refresh.');
    await expect(page.getByTestId('refresh-due')).toHaveCount(0);
    await expect(bar).not.toContainText(/overdue|every \d/i);

    // A manual run succeeds: the bar shows the absolute time of the success and the attempt.
    expect(await runNow()).toBe(200);
    await expect(page.getByTestId('refresh-pill')).toHaveText(/^REFRESHED \d+S AGO$/);
    const lastSuccess = page.getByTestId('refresh-last-success').locator('time');
    await expect(lastSuccess).toHaveText(/\b20\d{2}\b/);
    await expect(page.getByTestId('refresh-last-attempt')).toContainText('succeeded');
    await expect(page.getByTestId('refresh-due')).toHaveCount(0);
    const firstSuccess = await lastSuccess.textContent();
    expect(firstSuccess).toBeTruthy();

    // Scheduled: the expected interval appears, and fresh data is not overdue.
    expect(await configure({ ...onDemand, interval_seconds: 60 })).toBe(200);
    await open();
    await expect(page.getByTestId('refresh-cadence')).toContainText('Refreshes every 1m');
    await expect(page.getByTestId('refresh-due')).toContainText('Next refresh expected');
    await expect(page.getByTestId('refresh-overdue')).toHaveCount(0);

    // Failure after success: the next run exceeds the storage quota, so the latest attempt fails
    // while the previous success (same absolute time) stays on screen.
    expect(await configure({ ...onDemand, args: { message: 'x'.repeat(300_000) }, interval_seconds: 60 })).toBe(200);
    await open();
    await page.waitForTimeout(RUN_RATE_LIMIT_MS);
    expect(await runNow()).toBeGreaterThanOrEqual(400);
    await expect(page.getByTestId('refresh-pill')).toHaveText('REFRESH FAILED');
    await expect(page.getByTestId('refresh-last-attempt')).toContainText('failed');
    await expect(page.getByTestId('refresh-last-success').locator('time')).toHaveText(firstSuccess!);
    await expect(page.getByTestId('refresh-freshness')).toContainText('still shown');

    await page.reload();
    await expect(page.getByTestId('refresh-pill')).toHaveText('REFRESH FAILED');
    await expect(page.getByTestId('refresh-last-success').locator('time')).toHaveText(firstSuccess!);

    // Anonymous public-link visitors never see the schedule: no bar, no connector details, no fetch.
    const publicRes = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/public`, {
      headers: { origin: APP_ORIGIN },
      data: { public: true },
    });
    expect(publicRes.status(), await publicRes.text()).toBe(200);
    const anonymous = await browser.newContext({ baseURL: APP_ORIGIN });
    try {
      const visitor = await anonymous.newPage();
      const scheduleRequests: string[] = [];
      visitor.on('request', (request) => {
        if (/\/refresh(\?|$)/.test(request.url())) scheduleRequests.push(request.url());
      });
      await visitor.goto(`/a/${artifact.slug}`);
      await expect(visitor.getByTestId('artifact-frame')).toBeVisible();
      await expect(visitor.getByTestId('refresh-freshness')).toHaveCount(0);
      await expect(visitor.getByTestId('refresh-pill')).toHaveCount(0);
      await expect(visitor.getByText('e2e-freshness')).toHaveCount(0);
      expect(scheduleRequests).toEqual([]);
    } finally {
      await anonymous.close();
    }
  });
});
