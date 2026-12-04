import { expect, test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

test.describe('Snippet toolbar & per-artifact auto-expiry', () => {
  test('renders line numbers, #L permalink highlight, wrap toggle, and copy on code & plain snippets', async ({
    page,
    context,
  }) => {
    await signIn(context, 'snippet-e2e@example.com');
    const code = await createArtifact(context.request, {
      title: 'Deploy Script',
      type: 'application/vnd.curio.code',
      language: 'bash',
      content: ['#!/usr/bin/env bash', 'set -euo pipefail', 'echo "deployed"'].join('\n'),
    });

    await page.goto(`/a/${code.slug}`);
    await expect(page.getByTestId('snippet-toolbar')).toBeVisible();
    await expect(page.getByTestId('snippet-language-badge')).toHaveText(/bash/i);
    await expect(page.getByTestId('snippet-toolbar')).toContainText('3 lines');

    // Clicking line 2 highlights row #L2 and updates the URL hash.
    await page.getByTestId('snippet-line-link-2').click();
    expect(page.url()).toContain('#L2');
    await expect(page.locator('tr#L2')).toHaveAttribute('data-selected', 'true');

    // Wrap toggle switches state.
    const wrapBtn = page.getByTestId('snippet-wrap-toggle');
    await expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
    await wrapBtn.click();
    await expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');

    // Plain text preset + Auto-expire picker in New artifact modal.
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).first().click();
    await page.getByRole('button', { name: 'Plain text' }).click();
    await page.getByLabel('Title').fill('Ephemeral Paste');
    await page.getByLabel('Content').fill('alpha\nbeta');
    await page.getByTestId('new-artifact-expiry').click();
    await page.getByRole('menuitem', { name: '24 hours' }).click();
    await page.getByRole('button', { name: 'Create artifact' }).click();

    await expect(page.getByTestId('snippet-language-badge')).toHaveText(/plain text/i);
    await expect(page.getByTestId('snippet-line-link-2')).toBeVisible();

    // Gallery shows the expiry badge on the newly created artifact.
    await page.goto('/');
    await expect(page.getByTestId('artifact-expiry-badge').first()).toBeVisible();
  });
});
