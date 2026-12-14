import { test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

test('debug artifact page errors', async ({ page, context }) => {
  page.on('pageerror', (err) => console.log('PAGEERROR:', err.stack));
  page.on('console', (msg) => { if (msg.type() === 'error') console.log('CONSOLE:', msg.text()); });
  await signIn(context, 'debug-perf@example.com');
  const artifact = await createArtifact(context.request, {
    title: 'Debug', type: 'text/markdown', content: '# Debug\n',
  });
  const res = await page.goto(`/a/${artifact.slug}`);
  console.log('STATUS', res?.status());
  await page.waitForTimeout(1500);
  console.log('MORE', await page.getByTestId('artifact-more-menu').count());
  await page.getByTestId('artifact-more-menu').click();
  await page.waitForTimeout(300);
  console.log('ACTIVITY', await page.getByTestId('activity-button').count());
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId('artifact-actions-menu').click();
  await page.waitForTimeout(300);
  console.log('ACTIVITY2', await page.getByTestId('activity-button').count());
});
