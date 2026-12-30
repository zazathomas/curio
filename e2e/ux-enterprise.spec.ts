import { expect, test, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test';
import { APP_ORIGIN, blockExternal, mcpClient, signIn, tokenFor } from './helpers';

/**
 * UI-UX Enterprise suite (U1–U6): themes, responsive shell, sign-in deep link, command
 * palette, gallery table view, artifact workspace, and the operator console — across
 * desktop and 390×844 mobile viewports.
 */

/** Mobile viewport used across the enterprise suite (UI-UX plan §1.1). */
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

/** Create a fresh browser context with the mobile viewport. */
async function mobileContext(browser: import('@playwright/test').Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: MOBILE_VIEWPORT });
  return context;
}

/** Sign in + create an artifact through the API (fast setup for UI assertions). */
async function createArtifact(
  context: BrowserContext,
  title: string,
  content = '# Enterprise check\n\nBody text.',
): Promise<string> {
  const response = await context.request.post('/api/v1/artifacts', {
    data: { title, type: 'text/markdown', content },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { slug: string }).slug;
}

/** Assert the page has no horizontal overflow on the current viewport. */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/** Axis-aligned box as reported by Locator.boundingBox(). */
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounding rect of an element's first non-empty descendant text node. */
async function firstTextRect(locator: Locator): Promise<Box> {
  return locator.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let textNode: Text | null = null;
    let current = walker.nextNode();
    while (current) {
      if (current.textContent && current.textContent.trim().length > 0) {
        textNode = current as Text;
        break;
      }
      current = walker.nextNode();
    }
    const range = document.createRange();
    if (textNode) range.selectNodeContents(textNode);
    else range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
}

test.describe('responsive shell (UI-UX U2)', () => {
  test('mobile (390×844): hamburger drawer opens and navigates; active nav gets aria-current', async ({
    browser,
  }) => {
    const context = await mobileContext(browser);
    const page = await context.newPage();
    await signIn(context, 'mobile-nav@example.com');
    await createArtifact(context, 'Mobile nav seed');
    await page.goto('/');

    // The primary nav rail and its collapse toggle are desktop-only: on small screens the links
    // sit behind the hamburger instead.
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(page.getByTestId('nav-collapse-toggle')).toBeHidden();
    const hamburger = page.getByRole('button', { name: 'Open navigation menu' });
    await expect(hamburger).toBeVisible();
    const box = await hamburger.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(box?.width).toBeGreaterThanOrEqual(44);

    await hamburger.click();
    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('link', { name: 'Inbox' })).toBeVisible();
    // Account utilities moved out of the desktop header into the rail user block; the mobile
    // drawer renders the same user menu.
    await drawer.getByTestId('nav-account').click();
    await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Settings' })).toHaveCount(0);

    // Drawer link navigates and closes the drawer.
    await drawer.getByRole('link', { name: 'Inbox' }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // Desktop nav (hidden on mobile) is not rendered visually but aria-current is a
    // desktop assertion — verify on a desktop viewport in a later test.
    await context.close();
  });

  test('mobile (390×844): comments side-rail drawer opens on an artifact and posts a comment', async ({
    browser,
  }) => {
    const context = await mobileContext(browser);
    const page = await context.newPage();
    await signIn(context, 'mobile-rail@example.com');
    const slug = await createArtifact(context, 'Mobile rail artifact');
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: 'Mobile rail artifact' })).toBeVisible();

    // Comments stay a visible toolbar action on phones and open the slide-over context-pane
    // drawer without a second entry in the More menu.
    await page.getByTestId('toolbar-comments-button').click();
    const rail = page.getByRole('dialog', { name: 'Comments' });
    await expect(rail).toBeVisible();

    // Post a comment from inside the drawer.
    await rail.getByRole('textbox', { name: 'Comment' }).fill('Posted from a phone.');
    await rail.getByRole('button', { name: 'Post comment' }).click();
    await expect(rail.getByText('Posted from a phone.')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Escape closes the drawer; the More trigger stays reachable for the next action.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('artifact-more-menu')).toBeVisible();

    // Desktop: comments stay hidden by default until opened from the toolbar button, then render inline.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('workspace-pane')).toHaveCount(0);
    await page.getByTestId('toolbar-comments-button').click();
    await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();
    await expect(page.getByTestId('workspace-pane')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The open pane is reflected on the toolbar button, and the menu keeps no duplicate entry.
    await expect(page.getByTestId('toolbar-comments-button')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('artifact-more-menu').click();
    await expect(page.getByTestId('comments-button')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await context.close();
  });

  test('desktop nav is a sticky left rail that collapses to index markers and remembers the state', async ({
    page,
  }) => {
    await signIn(page.context(), 'nav-collapse@example.com');
    await page.goto('/settings');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    const header = page.locator('header[data-app-header]');
    const main = page.locator('#main-canvas');
    // The collapse toggle is the first thing in the rail, above its link list, and never in the
    // header. (Anchor it by test id: its accessible name flips with the state.)
    const toggle = nav.getByTestId('nav-collapse-toggle');
    const firstLink = nav.getByRole('link', { name: 'All artifacts' });
    await expect(toggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect(header.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await expect(nav.locator('#primary-nav-list')).toBeVisible();

    /** Boxes of the rail, <main>, the toggle, and the first link; null until all are laid out. */
    async function railBoxes(): Promise<{ nav: Box; main: Box; toggle: Box; firstLink: Box } | null> {
      const [navBox, mainBox, toggleBox, firstLinkBox] = await Promise.all([
        nav.boundingBox(),
        main.boundingBox(),
        toggle.boundingBox(),
        firstLink.boundingBox(),
      ]);
      return navBox && mainBox && toggleBox && firstLinkBox
        ? { nav: navBox, main: mainBox, toggle: toggleBox, firstLink: firstLinkBox }
        : null;
    }
    /** Gap from the rail's right edge to <main>'s left edge (negative: the rail overlaps main). */
    const gapToMain = async (): Promise<number> => {
      const boxes = await railBoxes();
      return boxes ? boxes.main.x - (boxes.nav.x + boxes.nav.width) : Number.NEGATIVE_INFINITY;
    };
    /** Gap from the toggle's bottom edge to the first link's top edge. */
    const gapToggleToFirstLink = async (): Promise<number> => {
      const boxes = await railBoxes();
      return boxes ? boxes.firstLink.y - (boxes.toggle.y + boxes.toggle.height) : Number.NEGATIVE_INFINITY;
    };
    /** Distance from the toggle's centre line to the rail's centre line. */
    const toggleCentreOffset = async (): Promise<number> => {
      const boxes = await railBoxes();
      return boxes
        ? Math.abs(boxes.toggle.x + boxes.toggle.width / 2 - (boxes.nav.x + boxes.nav.width / 2))
        : Number.POSITIVE_INFINITY;
    };
    /** Distance from the toggle's right edge to the rail's right edge. */
    const toggleRightEdgeOffset = async (): Promise<number> => {
      const boxes = await railBoxes();
      return boxes
        ? Math.abs(boxes.nav.x + boxes.nav.width - (boxes.toggle.x + boxes.toggle.width))
        : Number.POSITIVE_INFINITY;
    };
    const railWidth = async (): Promise<number> => (await nav.boundingBox())?.width ?? 0;
    /** Width of the All artifacts label: ~1px while screen-reader-only, wider once shown. */
    const firstLabelWidth = async (): Promise<number> =>
      (await nav.getByRole('link', { name: 'All artifacts' }).getByText('All artifacts').boundingBox())?.width ?? 0;

    // Expanded by default: a ~195px rail in the content row to the left of <main>, with visible
    // labels and a "collapse" toggle showing a left-panel glyph, flush with the rail's right
    // edge and above the links.
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-label', 'Collapse navigation');
    await expect.poll(railWidth).toBeGreaterThanOrEqual(180);
    await expect.poll(railWidth).toBeLessThanOrEqual(210);
    expect(await gapToMain()).toBeGreaterThanOrEqual(-1);
    await expect(nav.getByRole('link', { name: 'All artifacts' })).toBeVisible();
    expect(await gapToggleToFirstLink()).toBeGreaterThanOrEqual(-1);
    // The Refined rail pads its header: the toggle sits one 16px gutter in from the edge.
    expect(await toggleRightEdgeOffset()).toBeLessThanOrEqual(18);
    await expect(toggle.locator('svg')).toHaveClass(/lucide-panel-left-close/);

    // Sticky and full height: the rail's top edge stays at the viewport top while the page
    // scrolls under it (a short viewport makes the settings page scrollable).
    const stickyTop = 0;
    await page.setViewportSize({ width: 1280, height: 560 });
    await expect
      .poll(async () => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThan(400);
    await page.evaluate(() => window.scrollTo(0, 300));
    await expect
      .poll(async () => Math.abs(((await nav.boundingBox())?.y ?? 0) - stickyTop))
      .toBeLessThanOrEqual(1);
    await expect.poll(async () => Math.round((await nav.boundingBox())?.height ?? 0)).toBe(560);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 1280, height: 720 });

    // Collapsed: a ~66px strip. Labels leave the layout but keep their accessible names, and
    // the toggle flips to "expand", shows the other left-panel glyph, and recentres in the narrow
    // rail while staying above the links.
    await toggle.click();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    const expandToggle = nav.getByRole('button', { name: 'Expand navigation' });
    await expect(expandToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(expandToggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect.poll(railWidth).toBeLessThan(80);
    expect(await gapToMain()).toBeGreaterThanOrEqual(-1);
    await expect(nav.getByRole('link', { name: 'All artifacts' })).toBeVisible();
    // The label is screen-reader-only (a ~1px clipped box) rather than gone.
    await expect.poll(firstLabelWidth).toBeLessThan(2);
    await expect.poll(gapToggleToFirstLink).toBeGreaterThanOrEqual(-1);
    await expect.poll(toggleCentreOffset).toBeLessThanOrEqual(1);
    await expectNoHorizontalOverflow(page);
    await expect(expandToggle.locator('svg')).toHaveClass(/lucide-panel-left-open/);

    // The choice persists across reloads, and toggling back restores the full rail with its
    // toggle right-aligned again.
    await page.reload();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    await expect(nav.getByRole('button', { name: 'Expand navigation' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect.poll(railWidth).toBeLessThan(80);
    await nav.getByRole('button', { name: 'Expand navigation' }).click();
    await expect(nav).not.toHaveAttribute('data-collapsed', 'true');
    await expect.poll(railWidth).toBeGreaterThanOrEqual(180);
    await expect.poll(railWidth).toBeLessThanOrEqual(210);
    await expect.poll(toggleRightEdgeOffset).toBeLessThanOrEqual(18);
    await expect.poll(gapToggleToFirstLink).toBeGreaterThanOrEqual(-1);
    await expect.poll(firstLabelWidth).toBeGreaterThan(20);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-label', 'Collapse navigation');
    await expect(toggle.locator('svg')).toHaveClass(/lucide-panel-left-close/);
  });

  test('signed-out visitors get no primary nav; it appears once signed in', async ({ browser }) => {
    // Desktop, fresh context: no nav rail and no hamburger, only brand + Sign in.
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await desktop.newPage();
    await page.goto('/settings');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    // The collapse toggle lives inside the rail, so it is gated with it: it would otherwise
    // control a list that is not rendered.
    await expect(page.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Collapse navigation' })).toHaveCount(0);
    // Two "Sign in" links live on this page: the header action, and the 401 ErrorPage CTA once
    // the lazy SettingsPage chunk lands. Scope to the header so the assertion cannot hit a
    // strict-mode collision when the CTA appears between retries.
    const headerSignIn = page.locator('header').getByRole('link', { name: 'Sign in' });
    await expect(headerSignIn).toBeVisible();
    await expect(headerSignIn).toHaveAttribute('href', '/auth/signin');
    await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', '401');
    await expect(page.getByTestId('curio-error-page').getByRole('link', { name: 'Sign in' })).toBeVisible();

    // An unknown route stays gated too: the 404 page renders with no nav rail, no hamburger, and
    // only the header Sign in action to move forward.
    await page.goto('/no-such-page-signed-out');
    await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', '404');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    await expect(page.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await expect(headerSignIn).toBeVisible();

    // Mobile, fresh context: the hamburger is gated too (no dead-end drawer), and the desktop
    // rail's toggle is not rendered.
    const mobile = await browser.newContext({ viewport: MOBILE_VIEWPORT });
    const mobilePage = await mobile.newPage();
    await mobilePage.goto('/');
    await expect(mobilePage.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    await expect(mobilePage.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(mobilePage.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await mobile.close();

    // Signing in restores the rail with the numbered links, and puts the collapse toggle at the
    // top of the rail (never in the header).
    await signIn(desktop, 'nav-gated@example.com');
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: 'All artifacts' })).toHaveAttribute('aria-current', 'page');
    const toggle = nav.getByTestId('nav-collapse-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect(nav.locator('#primary-nav-list')).toBeVisible();
    await expect(page.locator('header[data-app-header]').getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await desktop.close();
  });

  test('the Inbox nav link carries the pending-confirmation count, which increments when an agent queues HL-2 shares', async ({
    page,
  }) => {
    const context = page.context();
    await signIn(context, 'badge-owner@example.com');
    const slug = await createArtifact(context, 'Badge artifact');
    await page.goto('/');
    // The Inbox is the single queue: no Confirmations link exists, and with nothing pending the
    // Inbox link carries no badge and says nothing about confirmations.
    const nav = page.getByRole('navigation', { name: 'Primary' });
    const inboxLink = nav.getByRole('link', { name: /Inbox/ });
    await expect(nav.getByRole('link', { name: /Confirmations/ })).toHaveCount(0);
    await expect(inboxLink).toBeVisible();
    await expect(page.getByTestId('confirmations-badge')).toHaveCount(0);
    await expect(inboxLink).not.toContainText('confirmation');

    const token = await tokenFor(context, ['curio:read', 'curio:write', 'curio:share']);
    const mcp = mcpClient(APP_ORIGIN, token);
    await mcp.init();
    const first = await mcp.call('tools/call', {
      name: 'curio_share',
      arguments: { artifact: slug, emails: ['badge-one@example.com'], role: 'viewer' },
    });
    expect((first.structuredContent as { status?: string }).status).toBe('pending_confirmation');

    // A route change refreshes the count; the badge appears on the Inbox link with the pending
    // share, and the link's name and the badge tooltip both say what the number counts.
    await page.goto('/settings');
    const badge = inboxLink.getByTestId('confirmations-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText('1');
    await expect(badge).toHaveAttribute('title', '1 confirmation waiting for your review');
    await expect(inboxLink).toContainText('1 confirmation waiting for your review');

    const second = await mcp.call('tools/call', {
      name: 'curio_share',
      arguments: { artifact: slug, emails: ['badge-two@example.com'], role: 'viewer' },
    });
    expect((second.structuredContent as { status?: string }).status).toBe('pending_confirmation');
    await page.goto('/');
    await expect(badge).toHaveText('2');
    await expect(inboxLink).toContainText('2 confirmations waiting for your review');
  });

  test('operator branding banner renders from live policy settings', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');

    // Operator sets workspace branding through the policies API (U6 console preview).
    const update = await context.request.put('/api/v1/admin/policies', {
      data: {
        BRAND_NAME: 'Acme Artifacts',
        BRAND_BANNER_TEXT: 'INTERNAL — Engineering workspace',
        BRAND_BANNER_TONE: 'info',
      },
      headers: { origin: APP_ORIGIN },
    });
    expect(update.status(), await update.text()).toBe(200);

    await page.goto('/');
    const banner = page.locator('[data-branding-banner]');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveText('INTERNAL — Engineering workspace');
    await expect(page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Acme Artifacts' })).toBeVisible();

    // /auth/config exposes the same branding as public metadata.
    const config = await context.request.get('/auth/config');
    expect(config.ok()).toBeTruthy();
    const branding = ((await config.json()) as { branding: { name: string; banner_text: string } }).branding;
    expect(branding.name).toBe('Acme Artifacts');
    expect(branding.banner_text).toBe('INTERNAL — Engineering workspace');

    // Reset branding so later suites see the default workspace.
    const reset = await context.request.put('/api/v1/admin/policies', {
      data: { BRAND_NAME: 'Curio', BRAND_BANNER_TEXT: '', BRAND_BANNER_TONE: 'neutral' },
      headers: { origin: APP_ORIGIN },
    });
    expect(reset.ok()).toBeTruthy();
    await page.goto('/');
    await expect(page.locator('[data-branding-banner]')).toHaveCount(0);
  });
});

test.describe('sign-in deep link (UI-2)', () => {
  test('direct navigation to /auth/signin serves the SPA and renders the sign-in page', async ({
    page,
    request,
  }) => {
    // A fresh (signed-out) context: the document must be the app shell, not the API's JSON 404.
    const response = await page.goto('/auth/signin');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['content-type']).toContain('text/html');
    expect(response?.headers()['cache-control']).toBe('no-store');
    expect(await page.evaluate(() => document.contentType)).toBe('text/html');

    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Curio' })).toBeVisible();
    // E2E runs in local auth mode, so the loopback sign-in control is the rendered form.
    await expect(page.getByRole('button', { name: 'Continue as local developer' })).toBeVisible();

    // Only the sign-in route is a page: every other unmatched /auth/* path stays a JSON 404.
    const unknown = await request.get('/auth/unknown-route');
    expect(unknown.status()).toBe(404);
    expect(unknown.headers()['content-type']).toContain('application/json');
    expect(await unknown.json()).toEqual({ error: 'not_found' });
  });

});

test.describe('command palette + shortcuts (UI-UX U3)', () => {
  test('Ctrl+K opens the palette, searches artifacts, and Enter navigates to /a/:slug', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'palette-user@example.com');
    const slug = await createArtifact(context, 'Palette navigation target');
    await page.goto('/');

    // Ctrl+K (Control on Linux/Windows, Meta on macOS) opens the palette.
    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    const input = palette.getByRole('combobox', { name: 'Search commands and artifacts' });
    await expect(input).toBeFocused();

    // Combobox + listbox semantics with an active descendant.
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await expect(input).toHaveAttribute('aria-controls', 'command-listbox');
    await expect(palette.getByRole('listbox', { name: 'Commands' })).toBeVisible();

    // Type a query; artifact results appear and the active option is tracked.
    await input.fill('Palette navigation');
    const option = palette.getByRole('option', { name: /Palette navigation target/ });
    await expect(option).toBeVisible();
    await expect(input).toHaveAttribute('aria-activedescendant', /.*/);

    // Enter runs the active option and navigates to the artifact.
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`/a/${slug}`);
    await expect(palette).toHaveCount(0);
  });

  test('palette keyboard navigation: arrows move, Escape closes, header button opens', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'palette-keys@example.com');
    await page.goto('/');

    // The rail user menu opens the palette too (the desktop header is gone).
    await page.getByTestId('nav-account').click();
    await page.getByRole('menuitem', { name: /Command palette/ }).click();
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    const input = palette.getByRole('combobox');

    // Arrow keys move the active option inside the listbox.
    const options = palette.getByRole('option');
    await expect(options.first()).toBeVisible();
    await page.keyboard.press('ArrowDown');
    const firstActive = await input.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    const secondActive = await input.getAttribute('aria-activedescendant');
    expect(firstActive).not.toBe(secondActive);
    await page.keyboard.press('ArrowUp');
    const backActive = await input.getAttribute('aria-activedescendant');
    expect(backActive).toBe(firstActive);

    // Escape closes the palette cleanly.
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
  });

  test('palette navigation + appearance commands work end to end', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'palette-nav@example.com');
    await page.goto('/');

    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    await palette.getByRole('combobox').fill('Shared with me');
    await palette.getByRole('option', { name: 'Go to Shared with me' }).click();
    await expect(page).toHaveURL(/\?scope=shared$/);
    await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Shared' }),
    ).toHaveAttribute('aria-current', 'page');

    // Appearance commands switch the theme live.
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await palette.getByRole('combobox').fill('Dark theme');
    await palette.getByRole('option', { name: 'Switch to Dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  });

  test('Ctrl+K is ignored while another modal is capturing input', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'palette-modal@example.com');
    await page.goto('/');

    // Open the new-artifact dialog (a real modal capturing input).
    await page.getByRole('button', { name: 'New artifact' }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();

    // Ctrl+K must not open the palette behind the modal.
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('command-palette')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('? opens the shortcuts sheet outside inputs and Escape closes it', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'shortcuts-user@example.com');
    await page.goto('/');

    // `?` outside text inputs opens the sheet.
    await page.keyboard.press('?');
    const modal = page.getByTestId('shortcuts-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
    await expect(modal.getByText('Open the command palette')).toBeVisible();

    // Escape closes cleanly.
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);

    // Inside a text input, `?` types instead of opening the sheet.
    await page.getByLabel('Search artifacts').fill('?');
    await expect(modal).toHaveCount(0);
    await expect(page.getByLabel('Search artifacts')).toHaveValue('?');
  });
});

test.describe('enterprise gallery (UI-UX U4)', () => {
  test('list view: sort by title, multi-select, bulk move to folder, persistence', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'gallery-bulk@example.com');

    // Two artifacts to move, plus a folder to file them into.
    await createArtifact(context, 'Alpha bulk artifact', '# Alpha');
    await createArtifact(context, 'Beta bulk artifact', '# Beta');
    const folderResponse = await context.request.post('/api/v1/folders', {
      data: { name: 'Bulk folder' },
      headers: { origin: APP_ORIGIN },
    });
    expect(folderResponse.status(), await folderResponse.text()).toBe(201);
    const folderId = ((await folderResponse.json()) as { folder: { id: string } }).folder.id;

    await page.goto('/');
    await page.getByRole('button', { name: 'List view' }).click();
    const table = page.getByTestId('gallery-table');
    await expect(table).toBeVisible();

    // Sorting lives in the shared toolbar after Filters (works identically in grid and list views).
    const sort = page.getByLabel('Sort artifacts');
    const firstRow = table.locator('[data-testid^="artifact-row-"]').first();
    await sort.click();
    await page.getByRole('menuitem', { name: 'Title A–Z' }).click();
    await expect(firstRow).toContainText('Alpha bulk artifact');
    await sort.click();
    await page.getByRole('menuitem', { name: 'Title Z–A' }).click();
    await expect(firstRow).toContainText('Beta bulk artifact');

    // Select both artifacts and bulk-move them into the folder.
    await table.getByRole('checkbox', { name: 'Select Alpha bulk artifact' }).check();
    await table.getByRole('checkbox', { name: 'Select Beta bulk artifact' }).check();
    const bulkBar = page.getByTestId('bulk-action-bar');
    await expect(bulkBar).toBeVisible();
    await expect(bulkBar.getByText('2 selected')).toBeVisible();

    await bulkBar.getByRole('button', { name: 'Move selection to folder' }).click();
    await page.getByRole('menuitem', { name: 'Bulk folder' }).click();
    await expect(page.getByTestId('toast').first()).toContainText(/Moved 2 artifacts to "Bulk folder"/);

    // Both artifacts now live in the folder.
    await page.goto(`/?folder=${folderId}`);
    await expect(page.getByRole('link', { name: 'Alpha bulk artifact' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Beta bulk artifact' })).toBeVisible();

    // The list preference persists across a reload.
    await page.reload();
    await expect(page.getByTestId('gallery-table')).toBeVisible();
    await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('list view: bulk add a tag to selected artifacts', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'gallery-tag@example.com');
    await createArtifact(context, 'Tagged artifact', '# Tag me');

    await page.goto('/');
    await page.getByRole('button', { name: 'List view' }).click();
    await page.getByRole('checkbox', { name: 'Select Tagged artifact' }).check();
    await page.getByTestId('bulk-action-bar').getByLabel('Add tag to selection').fill('enterprise');
    await page.getByTestId('bulk-action-bar').getByRole('button', { name: 'Add tag' }).click();

    await expect(page.getByTestId('toast').first()).toContainText('Tagged 1 artifact with #enterprise');

    // The filter popover finds it by tag too.
    await page.getByTestId('gallery-filters-toggle').click();
    const filters = page.getByRole('dialog', { name: 'Filters' });
    await filters.getByLabel('Filter by tag').fill('enterprise');
    await expect(page.getByRole('link', { name: 'Tagged artifact' })).toBeVisible();
    await expect(filters.getByRole('button', { name: 'Clear filters' })).toBeEnabled();
  });

  test('workspace filters are rail links that set aria-current and update the scope', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'gallery-tabs@example.com');
    await page.goto('/');

    const nav = page.getByRole('navigation', { name: 'Primary' });
    const all = nav.getByRole('link', { name: 'All artifacts' });
    const starred = nav.getByRole('link', { name: 'Starred' });
    const shared = nav.getByRole('link', { name: 'Shared' });
    await expect(all).toHaveAttribute('aria-current', 'page');

    await starred.click();
    await expect(page).toHaveURL(/starred=1/);
    await expect(starred).toHaveAttribute('aria-current', 'page');
    await expect(all).not.toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'Starred' })).toBeVisible();

    await shared.click();
    await expect(page).toHaveURL(/scope=shared/);
    await expect(shared).toHaveAttribute('aria-current', 'page');
    await expect(starred).not.toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible();

    // Settings lives in the user block, not in the workspace filters.
    await expect(nav.getByRole('link', { name: 'Settings' })).toHaveCount(0);
    await page.getByTestId('nav-account').click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
    await expect(page).toHaveURL(/\/settings$/);
  });

  test('empty gallery shows onboarding with an MCP snippet; filters show a clear action', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'empty-gallery@example.com');
    // Headless Chromium needs explicit clipboard permission for the snippet copy button.
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP_ORIGIN });
    await page.goto('/');
    // Dismiss the auto-opened Getting Started popup for this empty workspace.
    const guideModal = page.getByTestId('getting-started-modal');
    await expect(guideModal).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guideModal).toHaveCount(0);

    // A brand-new user sees the rich empty state, not a blank list.
    const empty = page.getByTestId('empty-state');
    await expect(empty).toBeVisible();
    await expect(empty).toContainText('Nothing published yet');
    await expect(empty.getByRole('button', { name: 'Create your first artifact' })).toBeVisible();

    // The collapsible MCP quick-connect snippet copies cleanly.
    await empty.getByText('Connect an MCP agent').click();
    await expect(empty.getByText('npx -y curio-mcp')).toBeVisible();
    await empty.getByRole('button', { name: 'Copy' }).click();
    await expect(empty.getByRole('button', { name: 'Copied' })).toBeVisible();

    // With an active filter, the empty state offers "Clear filters" instead.
    await page.getByLabel('Search artifacts').fill('does-not-exist-anywhere');
    await expect(empty).toContainText('No matching artifacts');
    await empty.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.getByLabel('Search artifacts')).toHaveValue('');
    await expect(empty).toContainText('Nothing published yet');
  });

  test('grid view renders refined cards with badges and relative timestamps', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'grid-cards@example.com');
    await createArtifact(context, 'Grid card artifact', '# Grid card');
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
    const card = page.locator('li', { hasText: 'Grid card artifact' }).first();
    await expect(card).toBeVisible();
    await expect(card).toContainText('Markdown');
    await expect(card).toContainText('just now');
    await expect(card.getByRole('button', { name: 'Star Grid card artifact' })).toBeVisible();
  });

  test('skeletons render while the first page loads, in both views', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'skeletons@example.com');

    // Delay the artifacts response so the loading state is observable.
    await page.route('**/api/v1/artifacts?*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });

    await page.goto('/');
    await expect(page.getByTestId('skeleton-card').first()).toBeVisible();
    // The real content replaces the skeletons once the response lands.
    await expect(page.getByTestId('skeleton-card')).toHaveCount(0, { timeout: 10_000 });
    // Dismiss the empty-workspace Getting Started popup before switching to List view.
    if (await page.getByTestId('getting-started-modal').isVisible()) {
      await page.keyboard.press('Escape');
    }

    // List view shows skeleton rows instead.
    await page.getByRole('button', { name: 'List view' }).click();
    await page.route('**/api/v1/artifacts?*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    await page.reload();
    await expect(page.getByTestId('skeleton-row').first()).toBeVisible();
    await expect(page.getByTestId('skeleton-row')).toHaveCount(0, { timeout: 10_000 });
  });
});

test.describe('artifact workspace (UI-UX U5)', () => {
  test('inspect drawer: i shows SHA-256, capabilities, sandbox isolation, governance', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'inspect-user@example.com');
    const slug = await createArtifact(context, 'Inspected artifact');
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: 'Inspected artifact' })).toBeVisible();

    await page.keyboard.press('i');
    const drawer = page.getByTestId('inspect-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('SHA-256');
    // The SHA-256 value is 64 hex chars; the drawer shows the full digest.
    const sha = await drawer.locator('code.break-all').textContent();
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    await expect(drawer).toContainText('Sandbox isolation');
    await expect(drawer).toContainText('allow-scripts');
    await expect(drawer).toContainText('connect-src');
    await expect(drawer).toContainText('Governance');
    await expect(drawer).toContainText('Private');

    // The More menu opens the drawer too.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: 'Inspect artifact' }).click();
    await expect(drawer).toBeVisible();
  });

  test('raw source + live preview split pane resizes with ArrowRight and resets on double-click', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'split-user@example.com');
    const slug = await createArtifact(context, 'Split pane artifact', '# Split me');
    await page.goto(`/a/${slug}`);

    // Open the raw source + preview layout from the More menu.
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: 'Raw source + preview' }).click();
    await expect(page.getByRole('menu')).toBeHidden();

    const pane = page.getByTestId('split-pane');
    await expect(pane).toBeVisible();
    await expect(pane.getByTestId('split-pane-left')).toBeVisible();
    await expect(pane.getByTestId('split-pane-right')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Split pane artifact' })).toBeVisible();

    // Keyboard resize: the separator exposes its value and ArrowRight widens the left pane.
    const divider = page.getByTestId('split-divider');
    await divider.click();
    await expect(divider).toBeFocused();
    await expect(divider).toHaveAttribute('role', 'separator');
    await expect(divider).toHaveAttribute('aria-valuenow', '50');
    await page.keyboard.press('ArrowRight');
    await expect(divider).toHaveAttribute('aria-valuenow', '55');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(divider).toHaveAttribute('aria-valuenow', '45');

    // Double-click resets to 50/50.
    await divider.dblclick();
    await expect(divider).toHaveAttribute('aria-valuenow', '50');
  });

  test('actions surface as toasts with live-region semantics', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'toast-user@example.com');
    const slug = await createArtifact(context, 'Toast artifact', '# Toasts');
    await page.goto(`/a/${slug}`);

    // Tag bar is hidden by default and reveals from the actions dropdown; tag save announces via toast.
    await expect(page.getByTestId('artifact-tags-bar')).toHaveCount(0);
    await page.getByTestId('artifact-more-menu').click();
    await page.getByTestId('toggle-details-bar').click();
    await page.getByLabel('Tags (comma separated)').fill('ux');
    await page.getByRole('button', { name: 'Save tags' }).click();
    const toast = page.getByTestId('toast').first();
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Tags saved.');
    await expect(toast).toHaveAttribute('role', 'status');
  });

});

test.describe('themes + operator console (UI-UX U6)', () => {
  test('theme switching persists across reloads with data-theme applied before hydration', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'theme-user@example.com');
    await page.goto('/settings');
    const appearance = page.getByTestId('appearance-section');
    await expect(appearance).toBeVisible();

    // A fresh visitor starts in Refined dark before choosing anything.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Light theme from the Appearance card applies immediately. The radio input is
    // visually hidden (sr-only), so drive its visible label instead.
    await appearance.locator('label[for="theme-light"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');

    // High contrast, then dark, verifying each applies.
    await appearance.locator('label[for="theme-high-contrast"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'high-contrast');
    await appearance.locator('label[for="theme-dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Reload with light stored: the boot script applies it before hydration (no flash).
    await appearance.locator('label[for="theme-light"]').click();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const early = await page.evaluate(
      () =>
        new Promise<string | undefined>((resolve) => {
          requestAnimationFrame(() => resolve(document.documentElement.dataset.theme));
        }),
    );
    expect(early).toBe('light');
    await expect(page.getByTestId('appearance-section').getByRole('radio', { name: 'Light' })).toBeChecked();
  });

  test('operator console: SCIM token list drops revoked tokens', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');
    await page.goto('/admin');

    const list = page.getByTestId('scim-token-list');
    await expect(list).toBeVisible();
    await expect(list.getByTestId('scim-token-list-empty')).toBeVisible();

    // Mint twice: each new credential appears in the list (secret shown once, never in the list).
    await page.getByRole('button', { name: 'Mint SCIM token' }).click();
    await expect(page.getByTestId('scim-token')).toBeVisible();
    await page.getByRole('button', { name: 'Mint SCIM token' }).click();
    await expect(list.getByTestId('scim-token-row')).toHaveCount(2);
    // Only the 12-char prefix is listed; the 24-char secret is never rendered in the list.
    await expect(list).toContainText(/scim_[A-Za-z0-9_-]{7}…/);
    await expect(list).not.toContainText(/scim_[A-Za-z0-9_-]{20,}/);

    // Revoke is a two-step inline confirmation: focus lands on Confirm, and Cancel keeps the
    // credential without touching the server.
    const rows = list.getByTestId('scim-token-row');
    const first = rows.first();
    await first.getByTestId('scim-token-revoke').click();
    await expect(first).toContainText('Revoke this token?');
    await expect(first.getByTestId('scim-token-revoke-confirm')).toBeFocused();
    await first.getByRole('button', { name: 'Cancel' }).click();
    await expect(first).not.toContainText('Revoke this token?');
    await expect(first.getByTestId('scim-token-revoke')).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(page.getByText(/Revoked SCIM token/)).toHaveCount(0);

    // Confirmed, the row disappears and the outcome is announced.
    await first.getByTestId('scim-token-revoke').click();
    await first.getByTestId('scim-token-revoke-confirm').click();
    await expect(rows).toHaveCount(1);
    await expect(page.getByText(/Revoked SCIM token/)).toBeVisible();

    // Survives a reload (server-side filter, not just client state).
    await page.reload();
    await expect(rows).toHaveCount(1);
  });

  test('operator console: KPI strip, audit chips, expandable details, branding', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');
    // Seed some audit rows across a few namespaces.
    await createArtifact(context, 'Audit seed artifact', '# Audit');

    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();

    // KPI strip: chain status verifies, connectors and groups render.
    const kpi = page.getByTestId('kpi-strip');
    await expect(kpi).toBeVisible();
    await expect(kpi.getByTestId('kpi-chain-status')).toHaveText(/Verified|Failed/);
    await expect(kpi.getByTestId('kpi-connectors')).toContainText(/enabled/);
    await expect(kpi.getByTestId('kpi-groups')).toContainText(/group/);

    // Audit chips filter the visible rows by action prefix.
    const table = page.getByTestId('audit-table');
    await expect(table.locator('tbody tr').first()).toBeVisible();
    await page.getByTestId('audit-chips').getByRole('button', { name: 'Artifacts' }).click();
    // Every visible row is an artifact.* action (no detail rows are open yet).
    await expect(page.getByTestId('audit-detail-row')).toHaveCount(0);
    await expect(table.locator('tbody tr td:nth-child(4)').first()).toHaveText(/^artifact\./);

    // Switching to the Auth chip shows auth.* rows only.
    await page.getByTestId('audit-chips').getByRole('button', { name: 'Auth' }).click();
    await expect(table.locator('tbody tr td:nth-child(4)').first()).toHaveText(/^auth\./);

    // All chip + expandable detail rows show formatted details_json and prev_hash.
    await page.getByTestId('audit-chips').getByRole('button', { name: 'All' }).click();
    await table.locator('tbody tr').first().click();
    const detail = page.getByTestId('audit-detail-row').first();
    await expect(detail).toBeVisible();
    await expect(detail).toContainText('prev_hash');
    await expect(detail.locator('pre')).toBeVisible();

    // Branding: the operator editor persists and the banner renders in the shell.
    const branding = page.getByTestId('branding-editor');
    await expect(branding).toBeVisible();
    await branding.getByLabel('Name').fill('Acme Artifacts');
    await branding.getByLabel(/Banner text/).fill('INTERNAL — Ops console check');
    await branding.getByRole('button', { name: 'Save branding' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Workspace branding updated.' })).toBeVisible();

    await page.goto('/');
    await expect(page.locator('[data-branding-banner]')).toHaveText('INTERNAL — Ops console check');
    await expect(page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Acme Artifacts' })).toBeVisible();

    // Reset branding for the remaining suites.
    const reset = await context.request.put('/api/v1/admin/policies', {
      data: { BRAND_NAME: 'Curio', BRAND_BANNER_TEXT: '', BRAND_BANNER_TONE: 'neutral' },
      headers: { origin: APP_ORIGIN },
    });
    expect(reset.ok()).toBeTruthy();
  });

  test('operator audit log paginates server-side with selectable page size and filters', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');

    // Seed enough artifact.* audit rows to guarantee at least 2 full pages at the default 25/page.
    for (let i = 1; i <= 27; i += 1) {
      await createArtifact(context, `Audit page seed ${i}`, `# Seed ${i}`);
    }

    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();

    const table = page.getByTestId('audit-table');
    const prev = page.getByTestId('audit-prev-page');
    const next = page.getByTestId('audit-next-page');
    const indicator = page.getByTestId('audit-page-indicator');
    const countLabel = page.getByTestId('audit-shown-count');

    const page1Multi = /^Page 1 of (?:[2-9]|[1-9]\d+)$/;
    const page2Multi = /^Page 2 of (?:[2-9]|[1-9]\d+)$/;

    await expect(table.locator('tbody tr')).toHaveCount(25);
    await expect(prev).toBeDisabled();
    await expect(next).toBeEnabled();
    await expect(indicator).toHaveText(page1Multi);
    await expect(countLabel).toHaveText(/^Showing 1–25 of \d+$/);

    const page1FirstId = (await table.locator('tbody tr').first().locator('td').first().innerText()).trim();

    // Advance to page 2: rows change and Previous becomes enabled.
    await next.click();
    await expect(indicator).toHaveText(page2Multi);
    await expect(prev).toBeEnabled();
    await expect(countLabel).toHaveText(/^Showing 26–\d+ of \d+$/);
    const page2FirstId = (await table.locator('tbody tr').first().locator('td').first().innerText()).trim();
    expect(Number(page2FirstId)).toBeLessThan(Number(page1FirstId));

    // Clicking a chip resets back to Page 1 with server-side filtered rows.
    await page.getByTestId('audit-chips').getByRole('button', { name: 'Artifacts' }).click();
    await expect(indicator).toHaveText(page1Multi);
    await expect(table.locator('tbody tr')).toHaveCount(25);
    await expect(table.locator('tbody tr td:nth-child(4)').first()).toHaveText(/^artifact\./);

    // Switching page size to 50 / page reloads page 1 with >25 rows.
    await page.getByTestId('audit-page-size').click();
    await page.getByRole('menuitem', { name: '50 / page' }).click();
    await expect(indicator).toHaveText(/^Page 1 of \d+$/);
    await expect
      .poll(async () => table.locator('tbody tr').count())
      .toBeGreaterThan(25);

    // Step back to 25 / page and return via Previous/Next cleanly.
    await page.getByTestId('audit-page-size').click();
    await page.getByRole('menuitem', { name: '25 / page' }).click();
    await expect(table.locator('tbody tr')).toHaveCount(25);
    await next.click();
    await expect(indicator).toHaveText(page2Multi);
    await prev.click();
    await expect(indicator).toHaveText(page1Multi);
  });

  test('operator audit log: ID toggle aligns with column header and sibling cells', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');
    await createArtifact(context, 'Audit alignment seed', '# Align');
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();

    const table = page.getByTestId('audit-table');
    const headers = table.locator('thead th');
    const firstRow = table.locator('tbody tr').first();
    await expect(firstRow).toBeVisible();
    await expect(headers).toHaveCount(7);
    await expect(firstRow.locator('td')).toHaveCount(7);

    // Every column header's text left edge lines up with the first row's cell content left edge.
    for (let column = 0; column < 7; column += 1) {
      const headerRect = await firstTextRect(headers.nth(column));
      const cellRect = await firstTextRect(firstRow.locator('td').nth(column));
      expect(
        Math.abs(headerRect.x - cellRect.x),
        `column ${column} header/cell left edge (header ${headerRect.x}, cell ${cellRect.x})`,
      ).toBeLessThanOrEqual(2);
    }

    // The ID toggle text is flush with the `id` header (no extra .btn inset).
    const idHeaderRect = await firstTextRect(headers.nth(0));
    const idButtonRect = await firstTextRect(firstRow.locator('td').nth(0).locator('button'));
    expect(
      Math.abs(idHeaderRect.x - idButtonRect.x),
      `id header/toggle left edge (header ${idHeaderRect.x}, button ${idButtonRect.x})`,
    ).toBeLessThanOrEqual(2);

    // The ID toggle text top edge shares the row line with every sibling cell.
    for (let column = 1; column < 7; column += 1) {
      const cellRect = await firstTextRect(firstRow.locator('td').nth(column));
      expect(
        Math.abs(idButtonRect.y - cellRect.y),
        `column ${column} row top alignment (id ${idButtonRect.y}, cell ${cellRect.y})`,
      ).toBeLessThanOrEqual(2);
    }
  });

  test('operator audit log: overflowing details_json starts unclipped at the top of its scrollport', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'operator@example.com');

    // Intercept the audit feed with a tall multi-key payload that overflows max-h-56.
    const details: Record<string, string> = {};
    const longValue = 'wrap-me-'.repeat(12);
    for (let index = 1; index <= 24; index += 1) {
      details[`field_${String(index).padStart(2, '0')}`] = `${longValue}${index}`;
    }
    const entries = [
      {
        id: 999999,
        ts: Date.now(),
        actor_type: 'user',
        actor_id: null,
        actor_email: 'operator@example.com',
        action: 'artifact.create',
        artifact_id: 'abc12345',
        target_email: null,
        details,
        prev_hash: 'a'.repeat(64),
      },
    ];
    const auditRoute = /\/api\/v1\/admin\/audit\?/;
    const handler = async (route: Route): Promise<void> => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ entries, next_before_id: 999999, total: 1 }),
      });
    };
    await page.route(auditRoute, handler);

    try {
      await page.goto('/admin');
      await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();
      const firstRow = page.getByTestId('audit-table').locator('tbody tr').first();
      await expect(firstRow).toBeVisible();
      await firstRow.locator('button').first().click();

      const detail = page.getByTestId('audit-detail-row').first();
      await expect(detail).toBeVisible();
      const pre = detail.locator('pre');
      await expect(pre).toBeVisible();

      const metrics = await pre.evaluate((element) => {
        const style = getComputedStyle(element);
        const preRect = element.getBoundingClientRect();
        const text = element.firstChild;
        if (!text || text.nodeType !== Node.TEXT_NODE) throw new Error('details pre has no text node');
        const content = text.textContent ?? '';
        const firstIndex = content.search(/\S/);
        const lastIndex = content.search(/\S(?=\s*$)/);
        if (firstIndex === -1 || lastIndex === -1) throw new Error('details pre is empty');
        const range = document.createRange();
        range.setStart(text, firstIndex);
        range.setEnd(text, firstIndex + 1);
        const firstChar = range.getBoundingClientRect();
        range.setStart(text, lastIndex);
        range.setEnd(text, lastIndex + 1);
        const lastChar = range.getBoundingClientRect();
        return {
          display: style.display,
          overflowY: style.overflowY,
          scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
          preTop: preRect.top,
          preBottom: preRect.bottom,
          firstChar: content[firstIndex],
          firstTop: firstChar.top,
          firstBottom: firstChar.bottom,
          lastTop: lastChar.top,
          lastBottom: lastChar.bottom,
        };
      });

      expect(metrics.display).toBe('block');
      expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
      expect(['auto', 'scroll']).toContain(metrics.overflowY);
      expect(metrics.scrollTop).toBe(0);
      expect(metrics.firstChar).toBe('{');
      expect(metrics.firstTop).toBeGreaterThanOrEqual(metrics.preTop);
      expect(metrics.firstBottom).toBeLessThanOrEqual(metrics.preBottom);
      expect(metrics.firstTop).toBeLessThan(metrics.preTop + metrics.clientHeight / 2);

      // Scrolling to the end still keeps the last character inside the scrollport.
      const scrolled = await pre.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        const preRect = element.getBoundingClientRect();
        const text = element.firstChild;
        if (!text || text.nodeType !== Node.TEXT_NODE) throw new Error('details pre has no text node');
        const content = text.textContent ?? '';
        const lastIndex = content.search(/\S(?=\s*$)/);
        if (lastIndex === -1) throw new Error('details pre is empty');
        const range = document.createRange();
        range.setStart(text, lastIndex);
        range.setEnd(text, lastIndex + 1);
        const lastChar = range.getBoundingClientRect();
        return {
          scrollTop: element.scrollTop,
          lastTop: lastChar.top,
          lastBottom: lastChar.bottom,
          preTop: preRect.top,
          preBottom: preRect.bottom,
        };
      });
      expect(scrolled.scrollTop).toBeGreaterThan(0);
      expect(scrolled.lastTop).toBeGreaterThanOrEqual(scrolled.preTop);
      expect(scrolled.lastBottom).toBeLessThanOrEqual(scrolled.preBottom);

      // prev_hash renders as a full-width block inside the detail cell.
      const code = detail.locator('code');
      await expect(code).toHaveCSS('display', 'block');
      const [codeBox, cellBox] = await Promise.all([code.boundingBox(), detail.locator('td').boundingBox()]);
      expect(codeBox).not.toBeNull();
      expect(cellBox).not.toBeNull();
      if (codeBox && cellBox) {
        // The td has 10px horizontal padding on each side, so the block fills the inner width.
        expect(Math.abs(codeBox.width - (cellBox.width - 20))).toBeLessThanOrEqual(1);
      }
    } finally {
      await page.unroute(auditRoute, handler);
    }

    // The interceptor is gone: reloading renders the real audit rows again.
    await page.reload();
    await expect(page.getByTestId('audit-table').locator('tbody tr').first()).toBeVisible();
    await expect(page.getByTestId('audit-table')).not.toContainText('field_01');
  });
});

test.describe('Refined design language in the browser', () => {
  test('primary actions are Refined blue in light and dark, including untouched legacy routes', async ({ page }) => {
    await signIn(page.context(), 'refined-primary@example.com');
    await page.goto('/settings');
    const cta = page.getByRole('button', { name: 'Create token' });

    // Default dark: #5b8cff fill / #0b1020 label on 8px control corners.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(cta).toHaveCSS('background-color', 'rgb(91, 140, 255)');
    await expect(cta).toHaveCSS('color', 'rgb(11, 16, 32)');
    await expect(cta).toHaveCSS('border-radius', '8px');

    await page.goto('/');
    const galleryCta = page.getByRole('button', { name: 'New artifact' }).first();
    await expect(galleryCta).toHaveCSS('background-color', 'rgb(91, 140, 255)');
    await expect(galleryCta).toHaveCSS('color', 'rgb(11, 16, 32)');

    // Light: #2358c9 fill / #ffffff label, including legacy inverted-ink pairs.
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'light'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(galleryCta).toHaveCSS('background-color', 'rgb(35, 88, 201)');
    await expect(galleryCta).toHaveCSS('color', 'rgb(255, 255, 255)');
    await galleryCta.hover();
    await expect(galleryCta).toHaveCSS('filter', 'brightness(1.13)');
    await page.goto('/settings');
    await expect(cta).toHaveCSS('background-color', 'rgb(35, 88, 201)');
    await expect(cta).toHaveCSS('color', 'rgb(255, 255, 255)');
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'dark'));
  });

  test('headings use editorial serif and cards/controls use the 10px/8px radius', async ({ page }) => {
    await signIn(page.context(), 'refined-type@example.com');
    await page.goto('/settings');
    const heading = await page.locator('h1').first().evaluate((element) => {
      const style = getComputedStyle(element);
      return { fontFamily: style.fontFamily, fontWeight: style.fontWeight, letterSpacing: style.letterSpacing };
    });
    expect(heading.fontFamily.toLowerCase()).toContain('source serif');
    expect(heading.fontFamily.toLowerCase()).not.toContain('mono');
    expect(heading.fontWeight).toBe('450');
    expect(Number.parseFloat(heading.letterSpacing)).toBeLessThan(0);

    // Settings cards and controls share the system geometry.
    await expect(page.getByTestId('appearance-section')).toHaveCSS('border-radius', '10px');
    await expect(page.getByRole('button', { name: 'Create token' })).toHaveCSS('border-radius', '8px');

    // The command palette is a card too, with the primary-blue active rail.
    await page.keyboard.press('Control+k');
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    await expect(palette).toHaveCSS('border-radius', '10px');
    await expect(palette.getByRole('option').first()).toHaveCSS('border-left-color', 'rgb(91, 140, 255)');
    await page.keyboard.press('Escape');
  });

  test('loads zero third-party requests across the app shell and pages', async ({ page }) => {
    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await signIn(page.context(), 'refined-offline@example.com');
    const slug = await createArtifact(page.context(), 'Offline shell artifact');

    for (const route of ['/', '/settings', '/inbox', `/a/${slug}`, '/admin', '/auth/signin']) {
      await page.goto(route);
      await expect(page.locator('body')).toBeVisible();
    }
    // The overlays load no remote fonts or icons either.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('command-palette')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('?');
    await expect(page.getByTestId('shortcuts-modal')).toBeVisible();
    await page.keyboard.press('Escape');

    expect(blocked).toEqual([]);
  });
});
