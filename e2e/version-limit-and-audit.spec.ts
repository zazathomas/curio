import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

test.describe('Version limit truncation warning & audit log actor', () => {
  test('warns before truncating excess versions from artifact dropdown and History page, and shows actor email in audit log', async ({
    page,
    context,
  }) => {
    await signIn(context, 'operator@example.com');
    const created = await createArtifact(context.request, {
      title: 'Version Cap Demo',
      type: 'text/markdown',
      content: '# v1\n',
    });

    // Publish v2, v3, v4 (4 total stored versions).
    for (let v = 2; v <= 4; v += 1) {
      const res = await context.request.put(`/api/v1/artifacts/${created.slug}`, {
        headers: { origin: APP_ORIGIN },
        data: { content: `# v${v}\n`, parent_version: v - 1, change_note: `Draft ${v}` },
      });
      expect(res.status(), await res.text()).toBe(200);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${created.slug}`);

    // 1. Custom version picker dropdown lists all 4 versions.
    await page.getByTestId('version-select-trigger').click();
    await expect(page.getByTestId('version-select-menu')).toBeVisible();
    await expect(page.getByTestId('version-option-1')).toBeVisible();
    await expect(page.getByTestId('version-option-4')).toBeVisible();
    await page.keyboard.press('Escape');

    // 2. Artifact dropdown -> Version limit -> lowering from 5 to 2 shows truncation warning!
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('open-max-versions-dialog').click();
    await expect(page.getByTestId('max-versions-dialog')).toBeVisible();
    await page.getByTestId('max-versions-modal-input').fill('2');
    await page.getByTestId('max-versions-modal-save').click();

    const warning = page.getByTestId('max-versions-truncation-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('v1, v2');

    // Going back does NOT truncate anything.
    await page.getByTestId('max-versions-cancel-truncate').click();
    await expect(warning).toHaveCount(0);
    const stillFour = await context.request.get(`/api/v1/artifacts/${created.slug}/versions`);
    expect(((await stillFour.json()) as { versions: unknown[] }).versions).toHaveLength(4);

    // Confirm truncation -> v1 and v2 are removed, v3 and v4 remain.
    await page.getByTestId('max-versions-modal-save').click();
    await expect(warning).toBeVisible();
    await page.getByTestId('max-versions-confirm-truncate').click();
    await expect(page.getByTestId('max-versions-dialog')).toHaveCount(0);

    await expect
      .poll(async () => {
        const res = await context.request.get(`/api/v1/artifacts/${created.slug}/versions`);
        return ((await res.json()) as { versions: { version: number }[] }).versions.map((v) => v.version);
      })
      .toEqual([4, 3]);

    // 3. History & diff page shows 2 / 2 max and lets owner raise limit to 3.
    await page.goto(`/a/${created.slug}/history`);
    await expect(page.getByTestId('history-max-versions-button')).toContainText('2 / 2 max');
    await page.getByTestId('history-max-versions-button').click();
    await page.getByTestId('max-versions-modal-input').fill('3');
    await page.getByTestId('max-versions-modal-save').click();
    await expect(page.getByTestId('history-max-versions-button')).toContainText('2 / 3 max');

    // 4. Audit log includes actor email + type for the max_versions_updated entry.
    await page.goto('/admin');
    const actorCells = page.getByTestId('audit-actor-cell');
    await expect(actorCells.first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('table').last()).toContainText('operator@example.com');
    await expect(page.locator('table').last()).toContainText('artifact.max_versions_updated');
  });
});
