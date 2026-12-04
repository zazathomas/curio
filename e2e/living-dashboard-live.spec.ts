import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Living Dashboard (P0): a mounted React dashboard using `window.curio.storage.onChange`
 * receives live `storage_updated` SSE events over the MessageChannel bridge and updates
 * its rendered metric in place without reloading the iframe or losing local UI state.
 */

const MCP_URL = `http://127.0.0.1:${Number(new URL(APP_ORIGIN).port) + 2}/mcp`;

const LIVE_DASHBOARD_REACT = `
import { useEffect, useState } from 'react';

export default function App() {
  const [mountId] = useState(() => 'mount-' + Math.random().toString(36).slice(2, 10));
  const [clicks, setClicks] = useState(0);
  const [metric, setMetric] = useState('loading');
  const [onChangeCount, setOnChangeCount] = useState(0);
  const [customEventCount, setCustomEventCount] = useState(0);

  useEffect(() => {
    let active = true;
    const loadMetric = async () => {
      try {
        const record = await window.curio.storage.get('live_metric');
        if (!active) return;
        const val = record && record.value && typeof record.value.echoed === 'string'
          ? record.value.echoed
          : 'empty';
        setMetric(val);
      } catch {
        // Bridge may not be ready yet; curio:ready retries immediately once connected.
      }
    };

    const onReady = () => {
      void loadMetric();
    };
    window.addEventListener('curio:ready', onReady);
    void loadMetric();

    const unsubscribe = window.curio.storage.onChange((detail) => {
      if (detail && detail.key === 'live_metric') {
        setOnChangeCount((n) => n + 1);
        void loadMetric();
      }
    });

    const onCustom = (event) => {
      const detail = event && event.detail;
      if (detail && detail.key === 'live_metric') {
        setCustomEventCount((n) => n + 1);
      }
    };
    window.addEventListener('curio:storage:updated', onCustom);

    return () => {
      active = false;
      window.removeEventListener('curio:ready', onReady);
      window.removeEventListener('curio:storage:updated', onCustom);
      unsubscribe();
    };
  }, []);

  return (
    <div className="p-6 space-y-3">
      <div data-testid="mount-id">{mountId}</div>
      <div data-testid="metric-value">{metric}</div>
      <div data-testid="local-clicks">{clicks}</div>
      <div data-testid="onchange-count">{onChangeCount}</div>
      <div data-testid="custom-event-count">{customEventCount}</div>
      <button type="button" data-testid="inc-clicks" onClick={() => setClicks((c) => c + 1)}>
        Increment
      </button>
    </div>
  );
}
`;

test.describe('living dashboard live updates (P0)', () => {
  test('updates a mounted React dashboard in place via storage.onChange without reloading the iframe or losing local state', async ({
    context,
    page,
  }) => {
    await signIn(context, 'operator@example.com');

    // Register a dedicated connector pointing to the in-process mock MCP server.
    const connectorRes = await context.request.post('/api/v1/admin/connectors', {
      headers: { origin: APP_ORIGIN },
      data: { name: 'e2e-live', url: MCP_URL, auth_kind: 'none', allowed_tools: ['echo'] },
    });
    expect([201, 409]).toContain(connectorRes.status());

    // Publish a React dashboard with shared storage + read-only connector tool.
    const artifact = await createArtifact(context.request, {
      title: 'Living React Dashboard',
      type: 'application/vnd.curio.react',
      content: LIVE_DASHBOARD_REACT,
      capabilities: ['connectors', 'storage'],
      connector_tools: ['e2e-live/echo'],
      storage_mode: 'shared',
    });

    // Seed initial shared storage value before opening the dashboard.
    const seed = await context.request.put(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/storage/live_metric`, {
      headers: { origin: APP_ORIGIN },
      data: { value: { echoed: 'initial-metric-1' } },
    });
    expect(seed.status(), await seed.text()).toBe(200);

    // Configure a storage_key refresh schedule.
    const configured = await context.request.put(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/refresh`, {
      headers: { origin: APP_ORIGIN },
      data: {
        connector_tool: 'e2e-live/echo',
        args: { message: 'live-metric-42' },
        target_kind: 'storage_key',
        target_key: 'live_metric',
        interval_seconds: 0,
        enabled: true,
      },
    });
    expect(configured.status(), await configured.text()).toBe(200);

    // Wait for the SSE stream to connect while navigating to the artifact page.
    const sseConnected = page.waitForResponse(
      (response) => response.url().includes(`/api/artifacts/${artifact.slug}/events`) && response.status() === 200,
    );
    await page.goto(`/a/${artifact.slug}`);
    await sseConnected;

    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await expect(page.getByTestId('storage-consent')).toBeVisible();
    await page.getByTestId('storage-consent-allow').click();

    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('metric-value')).toHaveText('initial-metric-1', { timeout: 15_000 });
    await expect(page.getByTestId('refresh-pill')).toHaveText('NOT REFRESHED YET');

    // Capture mount identity and mutate local component state inside the React iframe.
    const initialMountId = await frame.getByTestId('mount-id').textContent();
    expect(initialMountId).toMatch(/^mount-/);
    await frame.getByTestId('inc-clicks').click();
    await frame.getByTestId('inc-clicks').click();
    await expect(frame.getByTestId('local-clicks')).toHaveText('2');

    // Trigger a server-side refresh without touching the page.
    const refreshed = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      headers: { origin: APP_ORIGIN },
    });
    expect(refreshed.status(), await refreshed.text()).toBe(200);

    // The mounted React dashboard updates its metric in place over the MessageChannel bridge.
    await expect(frame.getByTestId('metric-value')).toHaveText('live-metric-42', { timeout: 15_000 });
    await expect(frame.getByTestId('onchange-count')).toHaveText('1');
    await expect(frame.getByTestId('custom-event-count')).toHaveText('1');

    // Proof that the iframe never reloaded and local React state survived untouched.
    await expect(frame.getByTestId('mount-id')).toHaveText(initialMountId!);
    await expect(frame.getByTestId('local-clicks')).toHaveText('2');

    // Refresh pill updated in place via refresh_status SSE.
    await expect(page.getByTestId('refresh-pill')).toHaveText(/^REFRESHED \d+S AGO$/);
  });
});
