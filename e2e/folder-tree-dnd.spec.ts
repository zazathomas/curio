import { expect, test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

test.describe('Vertical directory folder tree & drag-and-drop', () => {
  test('supports nested directories, expand/collapse, artifact drag-to-folder (grid & table), unfiling, and folder nesting/promotion', async ({
    page,
    context,
  }) => {
    await signIn(context, 'folder-dnd@example.com');

    const rfc = await createArtifact(context.request, {
      title: 'Storage RFC',
      type: 'text/markdown',
      content: '# Storage RFC\n\n- Design\n',
    });
    const spec = await createArtifact(context.request, {
      title: 'UI Spec',
      type: 'text/markdown',
      content: '# UI Spec\n',
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.getByTestId('folder-tree')).toBeVisible();

    // 1. Create two root folders via the sidebar form.
    await page.getByPlaceholder('New folder name').fill('Engineering');
    await page.getByRole('button', { name: 'Create folder' }).click();
    const engNode = page.locator('[data-folder-name="Engineering"]');
    await expect(engNode).toBeVisible();
    await expect(engNode).toHaveAttribute('data-depth', '0');

    await page.getByPlaceholder('New folder name').fill('Design');
    await page.getByRole('button', { name: 'Create folder' }).click();
    const designNode = page.locator('[data-folder-name="Design"]');
    await expect(designNode).toBeVisible();
    await expect(designNode).toHaveAttribute('data-depth', '0');

    // 2. Create an inline subfolder inside Engineering.
    await engNode.hover();
    await page.getByRole('button', { name: 'New subfolder in Engineering' }).click();
    await page.getByLabel('Subfolder name inside Engineering').fill('RFCs');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const rfcsNode = page.locator('[data-folder-name="RFCs"]');
    await expect(rfcsNode).toBeVisible();
    await expect(rfcsNode).toHaveAttribute('data-depth', '1');

    // Collapse & expand Engineering directory.
    await page.getByRole('button', { name: 'Collapse Engineering' }).click();
    await expect(rfcsNode).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand Engineering' }).click();
    await expect(rfcsNode).toBeVisible();

    // 3. Drag artifact card (Grid view) into nested subfolder RFCs.
    await page.getByTestId('folder-root-drop').getByRole('button', { name: 'All my artifacts' }).click();
    const rfcCard = page.getByTestId(`artifact-card-${rfc.slug}`);
    await expect(rfcCard).toBeVisible();
    await rfcCard.dragTo(rfcsNode);
    await expect(rfcsNode).toContainText('1');
    // Grid card shows the nested folder path badge ("Engineering / RFCs").
    await expect(page.getByTestId(`artifact-card-${rfc.slug}`).getByTestId('artifact-folder-badge')).toHaveText('Engineering / RFCs');

    // Opening RFCs shows Storage RFC inside it.
    await rfcsNode.getByRole('button', { name: 'RFCs', exact: true }).click();
    await expect(page.getByTestId(`artifact-card-${rfc.slug}`)).toBeVisible();
    await expect(page.getByTestId(`artifact-card-${spec.slug}`)).toHaveCount(0);

    // 4. Switch to Table view, drag UI Spec row into Design, then unfile back to root.
    await page.getByTestId('folder-root-drop').getByRole('button', { name: 'All my artifacts', exact: true }).click();
    await page.getByRole('button', { name: /Table view/ }).click();
    const specRow = page.getByTestId(`artifact-row-${spec.slug}`);
    await expect(specRow).toBeVisible();
    await specRow.dragTo(designNode);
    await expect(designNode).toContainText('1');
    // Table row shows the folder badge ("Design").
    await expect(page.getByTestId(`artifact-row-${spec.slug}`).getByTestId('artifact-folder-badge')).toHaveText('Design');

    await designNode.getByRole('button', { name: 'Design', exact: true }).click();
    await expect(page.getByTestId(`artifact-row-${spec.slug}`)).toBeVisible();

    // Drag UI Spec row onto "All my artifacts" root to unfile it.
    await page.getByTestId(`artifact-row-${spec.slug}`).dragTo(page.getByTestId('folder-root-drop'));
    await expect(designNode).toContainText('0');
    await expect(page.getByTestId(`artifact-row-${spec.slug}`)).toHaveCount(0);

    // 5. Drag Design folder into Engineering (nesting), then drag back to root (promoting).
    await designNode.dragTo(engNode);
    await expect(page.locator('[data-folder-name="Design"]')).toHaveAttribute('data-depth', '1');

    // Reload and verify hierarchy + artifact filing persisted server-side.
    await page.reload();
    await expect(page.locator('[data-folder-name="Design"]')).toHaveAttribute('data-depth', '1');
    await expect(page.locator('[data-folder-name="RFCs"]')).toHaveAttribute('data-depth', '1');
    await expect(page.locator('[data-folder-name="RFCs"]')).toContainText('1');

    // Promote Design back to root by dragging onto "All my artifacts".
    await page.locator('[data-folder-name="Design"]').dragTo(page.getByTestId('folder-root-drop'));
    await expect(page.locator('[data-folder-name="Design"]')).toHaveAttribute('data-depth', '0');

    // 5b. Rename and delete a folder directly from the directory tree actions menu (custom dialog, no browser confirm).
    let folderNativeDialog = false;
    page.on('dialog', () => {
      folderNativeDialog = true;
    });
    const designId = await page.locator('[data-folder-name="Design"]').getAttribute('data-folder-id');
    expect(designId).toBeTruthy();
    await page.locator('[data-folder-name="Design"]').hover();
    await page.getByTestId(`folder-actions-${designId}`).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const renameInput = page.getByTestId(`rename-folder-input-${designId}`);
    await renameInput.fill('Product Design');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-folder-name="Product Design"]')).toBeVisible();

    // Create a throwaway folder and delete it via the tree menu's custom confirmation modal.
    await page.getByPlaceholder('New folder name').fill('Temp Folder');
    await page.getByRole('button', { name: 'Create folder' }).click();
    const tempNode = page.locator('[data-folder-name="Temp Folder"]');
    await expect(tempNode).toBeVisible();
    const tempId = await tempNode.getAttribute('data-folder-id');
    await tempNode.hover();
    await page.getByTestId(`folder-actions-${tempId}`).click();
    await page.getByTestId(`delete-folder-action-${tempId}`).click();
    await expect(page.getByTestId('delete-folder-dialog')).toBeVisible();
    await page.getByTestId('delete-folder-cancel').click();
    await expect(tempNode).toBeVisible();

    await tempNode.hover();
    await page.getByTestId(`folder-actions-${tempId}`).click();
    await page.getByTestId(`delete-folder-action-${tempId}`).click();
    await page.getByTestId('delete-folder-confirm').click();
    await expect(tempNode).toHaveCount(0);
    expect(folderNativeDialog).toBe(false);

    // 6. Editor dropdown: move artifact between folders via "Move to folder" submenu.
    await page.goto(`/a/${rfc.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('move-to-folder-trigger').hover();
    await expect(page.getByTestId('move-to-folder-menu')).toBeVisible();
    await page.getByTestId('move-to-folder-menu').getByRole('menuitem', { name: 'Product Design' }).click();
    await expect(page.getByText(/Filed into Product Design/i).first()).toBeVisible({ timeout: 10_000 });

    const moved = await context.request.get(`/api/v1/artifacts/${rfc.slug}`);
    const movedBody = (await moved.json()) as { folder_id: string | null };
    expect(movedBody.folder_id).toBeTruthy();

    // Move back to root ("No folder (root)") from the editor dropdown.
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('move-to-folder-trigger').hover();
    await page.getByTestId('move-to-folder-none').click();
    await expect
      .poll(async () => {
        const res = await context.request.get(`/api/v1/artifacts/${rfc.slug}`);
        return ((await res.json()) as { folder_id: string | null }).folder_id;
      })
      .toBeNull();

    // 7. Delete artifact uses custom Radix dialog (never a native browser confirm popup).
    let nativeDialogFired = false;
    page.on('dialog', () => {
      nativeDialogFired = true;
    });
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('delete-artifact-trigger').click();
    await expect(page.getByTestId('delete-artifact-dialog')).toBeVisible();
    await expect(page.getByTestId('delete-artifact-dialog')).toContainText('Storage RFC');
    await page.getByTestId('delete-artifact-cancel').click();
    await expect(page.getByTestId('delete-artifact-dialog')).toHaveCount(0);

    // Re-open and confirm deletion -> redirects to gallery.
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('delete-artifact-trigger').click();
    await page.getByTestId('delete-artifact-confirm').click();
    await expect(page).toHaveURL(/\/$/);
    expect(nativeDialogFired).toBe(false);
  });
});
