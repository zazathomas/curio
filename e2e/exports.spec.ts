import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Milestone 15 browser wiring: the per-artifact export dropdown and the Settings bulk export
 * both request files from the sandboxed worker through the REST API (EX-2, EX-3).
 */

test.describe('exports (EX-2, EX-3)', () => {
  test('exports the current artifact from the viewer dropdown', async ({ page, context }) => {
    await signIn(context, 'export-ui@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Export me',
      type: 'text/markdown',
      content: '# Export me\n\nBody for the document.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByTestId('export-format').click();
    await page.getByRole('menuitem', { name: 'Word (.docx)' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('export-run').click(),
    ]);
    expect(download.suggestedFilename()).toBe(`${artifact.slug}-v1.docx`);
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const bytes = await readFile(filePath as string);
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');
    await expect(page.getByRole('status').filter({ hasText: 'Exported' })).toBeVisible();
  });

  test('downloads a bulk ZIP from Settings', async ({ page, context }) => {
    await signIn(context, 'export-bulk-ui@example.com');
    await createArtifact(context.request, { title: 'Bulk one', type: 'text/markdown', content: '# One\n' });
    await page.goto('/settings');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('bulk-export').click(),
    ]);
    expect(download.suggestedFilename()).toBe('curio-export.zip');
    const filePath = await download.path();
    const bytes = await readFile(filePath as string);
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');
    const audits = await context.request.get(`${APP_ORIGIN}/api/v1/me`);
    expect(audits.ok()).toBeTruthy();
  });
});
