import { expect, test } from '@playwright/test';
import { APP_ORIGIN, signIn } from './helpers';

/** RFC 8628 device sign-in, submitted as a person does it: through the rendered form. */
test('approves a device code from the link, and lets a mistyped code be retried', async ({ page, context }) => {
  await signIn(context, 'device@example.com');
  const registered = await context.request.post(`${APP_ORIGIN}/oauth/register`, {
    data: { client_name: 'Terminal', redirect_uris: ['http://127.0.0.1:43210/callback'] },
  });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const started = await context.request.post(`${APP_ORIGIN}/oauth/device`, { data: { client_id: clientId, scope: 'curio:read' } });
  const device = (await started.json()) as { device_code: string; user_code: string; verification_uri_complete: string };

  await page.goto(`${APP_ORIGIN}/device`);
  await page.getByLabel('Code').fill('AAAA-AAAA');
  await page.getByRole('button', { name: 'Approve device' }).click();
  await expect(page.getByRole('heading', { name: 'Could not approve that code' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve device' })).toBeVisible();

  await page.goto(device.verification_uri_complete);
  await expect(page.getByLabel('Code')).toHaveValue(device.user_code);
  const [card, field] = [await page.locator('main').boundingBox(), await page.getByLabel('Code').boundingBox()];
  expect(field!.x + field!.width, 'the code field stays inside its card').toBeLessThan(card!.x + card!.width);
  await page.getByRole('button', { name: 'Approve device' }).click();
  await expect(page.getByRole('heading', { name: 'Device approved' })).toBeVisible();

  const token = await context.request.post(`${APP_ORIGIN}/oauth/token`, {
    data: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: device.device_code },
  });
  expect(token.status(), await token.text()).toBe(200);
});
