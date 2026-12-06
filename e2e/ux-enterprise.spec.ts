import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { APP_ORIGIN, blockExternal, signIn } from './helpers';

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

/** Minimal MCP client used by the enterprise suite (badge + palette tests). */
function mcpClient(baseUrl: string, token: string) {
  let sessionId: string | null = null;
  let nextId = 0;
  return {
    async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      nextId += 1;
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }),
      });
      const newSession = response.headers.get('mcp-session-id');
      if (newSession) sessionId = newSession;
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as { result?: Record<string, unknown>; error?: unknown }) : {};
      if (parsed.error) throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
      return parsed.result ?? {};
    },
    async init(clientName = 'playwright'): Promise<void> {
      await this.call('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' },
      });
      await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
    },
  };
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

/** Create an agent token for the signed-in user (badge + palette tests). */
async function tokenFor(context: BrowserContext, scopes: string[]): Promise<string> {
  const response = await context.request.post('/api/v1/tokens', {
    data: { name: 'ux-e2e', scopes },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** Assert the page has no horizontal overflow on the current viewport. */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * Keyboard-focus a link in the sticky bottom bar and measure its focus ring. The bar holds
 * nothing but its links (the collapse toggle lives in the header), so reach the target from the
 * far end of the list: Tab forwards from the first link, or Shift+Tab backwards from the last
 * link when the target is the first one.
 */
async function focusBottomBarLink(page: Page, nav: Locator, name: string): Promise<FocusRing> {
  const links = nav.getByRole('link');
  const link = nav.getByRole('link', { name });
  const isFirst = await link.evaluate((element) => element === element.closest('ul')?.querySelector('a'));
  await (isFirst ? links.last() : links.first()).focus();
  const key = isFirst ? 'Shift+Tab' : 'Tab';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await page.keyboard.press(key);
    if (await link.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(link).toBeFocused();
  return link.evaluate((element) => {
    const style = getComputedStyle(element);
    const list = element.closest('ul');
    if (!list) throw new Error('Bottom bar link is not inside its list');
    const linkRect = element.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const offset = parseFloat(style.outlineOffset);
    // Outer edge of the ring: the link's border box grown by the (signed) outline offset.
    const outer = {
      left: linkRect.left - offset,
      right: linkRect.right + offset,
      top: linkRect.top - offset,
      bottom: linkRect.bottom + offset,
    };
    return {
      focusVisible: element.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
      outer,
      // The list is an overflow-x-auto row, which also clips on the y axis.
      listOverflowY: getComputedStyle(list).overflowY,
      list: { left: listRect.left, right: listRect.right, top: listRect.top, bottom: listRect.bottom },
    };
  });
}

interface FocusRing {
  focusVisible: boolean;
  outlineStyle: string;
  outlineWidth: number;
  outer: { left: number; right: number; top: number; bottom: number };
  listOverflowY: string;
  list: { left: number; right: number; top: number; bottom: number };
}

/**
 * The ring is painted (a solid outline at least 2px wide, on a keyboard-focused link) and lies
 * entirely inside the clipping list, so the bar's scroll container cannot cut it off.
 */
function expectVisibleFocusRing(ring: FocusRing): void {
  expect(ring.focusVisible).toBe(true);
  expect(ring.outlineStyle).toBe('solid');
  expect(ring.outlineWidth).toBeGreaterThanOrEqual(2);
  expect(ring.listOverflowY).toBe('auto');
  // Sub-pixel layout may leave fractions of a pixel between the two boxes.
  const tolerance = 0.5;
  expect(ring.outer.left).toBeGreaterThanOrEqual(ring.list.left - tolerance);
  expect(ring.outer.right).toBeLessThanOrEqual(ring.list.right + tolerance);
  expect(ring.outer.top).toBeGreaterThanOrEqual(ring.list.top - tolerance);
  expect(ring.outer.bottom).toBeLessThanOrEqual(ring.list.bottom + tolerance);
}

test.describe('responsive shell (UI-UX U2)', () => {
  test('mobile (390×844): hamburger drawer opens and navigates; active nav gets aria-current', async ({
    browser,
  }) => {
    const context = await mobileContext(browser);
    const page = await context.newPage();
    await signIn(context, 'mobile-nav@example.com');
    await page.goto('/');

    // The primary nav is collapsed behind the hamburger on small screens, and the header's
    // collapse toggle (desktop-only) is not shown either.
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
    await expect(drawer.getByRole('link', { name: 'Settings' })).toBeVisible();

    // Drawer link navigates and closes the drawer.
    await drawer.getByRole('link', { name: 'Settings' }).click();
    await expect(page).toHaveURL(/\/settings$/);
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
    await expect(page.getByRole('button', { name: /Comments/ })).toBeVisible();

    // On mobile the Comments button opens the slide-over side-rail drawer.
    await page.getByRole('button', { name: /Comments/ }).click();
    const rail = page.getByRole('dialog', { name: 'Comments' });
    await expect(rail).toBeVisible();

    // Post a comment from inside the drawer.
    await rail.getByRole('textbox', { name: 'Comment' }).fill('Posted from a phone.');
    await rail.getByRole('button', { name: 'Post comment' }).click();
    await expect(rail.getByText('Posted from a phone.')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Escape closes the drawer with focus restored to the Comments button.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Comments/ })).toBeFocused();

    // Desktop: the same button renders the rail inline instead of a dialog.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: /Comments/ }).click();
    await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await context.close();
  });

  test('desktop nav sets aria-current="page" on the active route', async ({ page }) => {
    await signIn(page.context(), 'nav-current@example.com');
    await page.goto('/settings');
    const settingsLink = page.getByRole('navigation', { name: 'Primary' }).getByRole('link', {
      name: 'Settings',
    });
    await expect(settingsLink).toHaveAttribute('aria-current', 'page');
    const galleryLink = page.getByRole('navigation', { name: 'Primary' }).getByRole('link', {
      name: 'Gallery',
    });
    await expect(galleryLink).not.toHaveAttribute('aria-current', 'page');

    await galleryLink.click();
    await expect(galleryLink).toHaveAttribute('aria-current', 'page');
    await expect(settingsLink).not.toHaveAttribute('aria-current', 'page');
  });

  test('desktop nav is a sticky bottom bar that collapses to index markers and remembers the state', async ({
    page,
  }) => {
    await signIn(page.context(), 'nav-collapse@example.com');
    await page.goto('/settings');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    const header = page.locator('header[data-app-header]');
    // The collapse toggle lives in the header's utility cluster, never inside the bar, and
    // controls the bar's list. (Anchor it by test id: its accessible name flips with the state.)
    const toggle = header.getByTestId('nav-collapse-toggle');
    const shortcuts = header.getByRole('button', { name: 'Keyboard shortcuts (press question mark)' });
    const viewport = page.viewportSize();
    await expect(nav.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await expect(nav.getByRole('button')).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect(nav.locator('#primary-nav-list')).toBeVisible();

    // Expanded by default: a full-width bar docked to the bottom of the viewport with visible
    // labels, and an "expanded" toggle in the header.
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-label', 'Collapse navigation');
    const expanded = await nav.boundingBox();
    expect(expanded).not.toBeNull();
    expect(viewport && expanded ? expanded.width : 0).toBeGreaterThanOrEqual(viewport?.width ? viewport.width - 1 : 0);
    await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    /** The bar hugs the bottom edge of the viewport while the page is scrollable. */
    const dockedToBottom = async (): Promise<void> => {
      await expect
        .poll(async () => {
          const box = await nav.boundingBox();
          const height = page.viewportSize()?.height ?? 0;
          return box ? Math.abs(box.y + box.height - height) : Number.POSITIVE_INFINITY;
        })
        .toBeLessThanOrEqual(1);
    };
    await page.evaluate(() => window.scrollTo(0, 0));
    await dockedToBottom();
    /** The toggle sits in the header's right-hand utility row: inside the header box, on the
        shortcuts button's line and to its right, with the brand at the other end of the row. */
    const toggleInHeaderUtilities = async (): Promise<void> => {
      const [headerBox, toggleBox, shortcutsBox, brandBox] = await Promise.all([
        header.boundingBox(),
        toggle.boundingBox(),
        shortcuts.boundingBox(),
        header.locator('a').first().boundingBox(),
      ]);
      if (!headerBox || !toggleBox || !shortcutsBox || !brandBox) {
        throw new Error('Header layout is not measurable');
      }
      expect(toggleBox.height).toBeGreaterThanOrEqual(44);
      expect(toggleBox.width).toBeGreaterThanOrEqual(44);
      expect(toggleBox.y).toBeGreaterThanOrEqual(headerBox.y);
      expect(toggleBox.y + toggleBox.height).toBeLessThanOrEqual(headerBox.y + headerBox.height);
      const middle = (box: { y: number; height: number }): number => box.y + box.height / 2;
      expect(Math.abs(middle(toggleBox) - middle(shortcutsBox))).toBeLessThanOrEqual(1);
      expect(toggleBox.x).toBeGreaterThanOrEqual(shortcutsBox.x + shortcutsBox.width - 1);
      expect(shortcutsBox.x).toBeGreaterThanOrEqual(brandBox.x + brandBox.width);
    };
    await toggleInHeaderUtilities();
    // The toggle shows a bottom-panel glyph, not a left-panel one.
    await expect(toggle.locator('svg')).toHaveClass(/lucide-panel-bottom-close/);

    // Keyboard focus paints a ring that is not clipped: the link list is a scroll container on
    // both axes, so the ring is drawn inset and its outer edge stays inside the list's box.
    expectVisibleFocusRing(await focusBottomBarLink(page, nav, 'Settings'));

    // Collapsed: a compact strip. Labels leave the layout but keep their accessible names, and
    // the header toggle flips to "expand".
    await toggle.click();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    const expandToggle = header.getByRole('button', { name: 'Expand navigation' });
    await expect(expandToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(expandToggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect
      .poll(async () => ((await nav.boundingBox())?.height ?? Number.POSITIVE_INFINITY))
      .toBeLessThan((expanded?.height ?? 0) - 1);
    await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    // The label is screen-reader-only (a ~1px clipped box) rather than gone.
    await expect
      .poll(async () => (await nav.getByRole('link', { name: 'Settings' }).getByText('Settings').boundingBox())?.width ?? 0)
      .toBeLessThan(2);
    await expectNoHorizontalOverflow(page);
    // Focusing a link inside the bar scrolls the page (the bar sits in the scrollport's bottom
    // padding), so return to the top before checking where the bar is docked.
    await page.evaluate(() => window.scrollTo(0, 0));
    await dockedToBottom();
    // Collapsing the bar leaves the header alone: the toggle stays in the utility row.
    await toggleInHeaderUtilities();
    await expect(expandToggle.locator('svg')).toHaveClass(/lucide-panel-bottom-open/);
    // The compact strip keeps an unclipped focus ring of its own.
    expectVisibleFocusRing(await focusBottomBarLink(page, nav, 'Settings'));

    // The choice persists across reloads and toggling back restores the full bar.
    await page.reload();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    await header.getByRole('button', { name: 'Expand navigation' }).click();
    await expect(nav).not.toHaveAttribute('data-collapsed', 'true');
    await expect
      .poll(async () => ((await nav.boundingBox())?.height ?? 0))
      .toBe(expanded?.height ?? 0);
    await expect
      .poll(async () => (await nav.getByRole('link', { name: 'Settings' }).getByText('Settings').boundingBox())?.width ?? 0)
      .toBeGreaterThan(20);
    await toggleInHeaderUtilities();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-label', 'Collapse navigation');

    // The desktop scrollport is padded by the bar's height, so a target scrolled to the bottom
    // edge of the page (anchor jumps, scrollIntoView) stops above the bar instead of under it.
    // The last control of the page content still has the footer below it, so the scroll is not
    // clamped and the padding is what keeps it clear.
    await page.setViewportSize({ width: 1280, height: 560 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect
      .poll(async () => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThan(400);
    const target = await page.evaluate(() => {
      const focusables = document.querySelectorAll<HTMLElement>(
        'main a[href], main button, main input, main select, main textarea, main [tabindex]:not([tabindex="-1"])',
      );
      const element = focusables.item(focusables.length - 1);
      if (!element) throw new Error('The page content has no focusable controls');
      element.scrollIntoView({ block: 'end' });
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const navTop = document.querySelector('[data-app-nav]')?.getBoundingClientRect().top ?? 0;
      return {
        scrolled: window.scrollY,
        // Bottom edge of the control's own focus ring.
        ringBottom: rect.bottom + parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth),
        navTop,
        viewportHeight: window.innerHeight,
        scrollPaddingBottom: getComputedStyle(document.documentElement).scrollPaddingBottom,
      };
    });
    expect(target.scrolled).toBeGreaterThan(0);
    expect(target.scrollPaddingBottom).toBe('64px');
    // Clear of the docked bar, with the 4rem padding to thank (a bare viewport edge would sit under it).
    expect(target.ringBottom).toBeLessThanOrEqual(target.navTop);
    expect(target.ringBottom).toBeLessThan(target.viewportHeight - 40);
  });

  test('signed-out visitors get no primary nav; it appears once signed in', async ({ browser }) => {
    // Desktop, fresh context: no bottom nav and no hamburger, only brand + Sign in.
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await desktop.newPage();
    await page.goto('/settings');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    // The header's collapse toggle is gated too: it would control a bar that is not rendered.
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

    // An unknown route stays gated too: the 404 page renders with no bottom nav, no hamburger, and
    // only the header Sign in action to move forward.
    await page.goto('/no-such-page-signed-out');
    await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', '404');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    await expect(page.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await expect(headerSignIn).toBeVisible();

    // Mobile, fresh context: the hamburger is gated too (no dead-end drawer).
    const mobile = await browser.newContext({ viewport: MOBILE_VIEWPORT });
    const mobilePage = await mobile.newPage();
    await mobilePage.goto('/');
    await expect(mobilePage.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    await expect(mobilePage.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(mobilePage.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await mobile.close();

    // Signing in restores the bottom bar with the numbered links, and puts the collapse toggle in
    // the header's utility row (never inside the bar).
    await signIn(desktop, 'nav-gated@example.com');
    await page.goto('/settings');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    const toggle = page.locator('header[data-app-header]').getByTestId('nav-collapse-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-controls', 'primary-nav-list');
    await expect(nav.locator('#primary-nav-list')).toBeVisible();
    await expect(nav.getByTestId('nav-collapse-toggle')).toHaveCount(0);
    await desktop.close();
  });

  test('header confirmations badge appears and increments when an agent queues HL-2 shares', async ({
    page,
  }) => {
    const context = page.context();
    await signIn(context, 'badge-owner@example.com');
    const slug = await createArtifact(context, 'Badge artifact');
    await page.goto('/');
    // No pending confirmations yet: no badge anywhere.
    await expect(page.getByTestId('confirmations-badge')).toHaveCount(0);

    const token = await tokenFor(context, ['curio:read', 'curio:write', 'curio:share']);
    const mcp = mcpClient(APP_ORIGIN, token);
    await mcp.init();
    const first = await mcp.call('tools/call', {
      name: 'curio_share',
      arguments: { artifact: slug, emails: ['badge-one@example.com'], role: 'viewer' },
    });
    expect((first.structuredContent as { status?: string }).status).toBe('pending_confirmation');

    // A route change refreshes the count; the badge appears with the pending share.
    await page.goto('/settings');
    const badge = page.getByTestId('confirmations-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText('1');

    const second = await mcp.call('tools/call', {
      name: 'curio_share',
      arguments: { artifact: slug, emails: ['badge-two@example.com'], role: 'viewer' },
    });
    expect((second.structuredContent as { status?: string }).status).toBe('pending_confirmation');
    await page.goto('/');
    await expect(badge).toHaveText('2');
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
    await expect(page.getByRole('link', { name: 'Acme Artifacts' })).toBeVisible();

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

  test('the post-redirect URL with query parameters renders the same sign-in page', async ({ page }) => {
    // /auth/verify and the OIDC callback send the browser here with a query string.
    const response = await page.goto('/auth/signin?next=%2F&error=oidc');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['content-type']).toContain('text/html');
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Curio' })).toBeVisible();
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

    // The header trigger opens the palette too.
    await page.getByRole('button', { name: 'Open command palette (Ctrl+K)' }).click();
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
    await expect(
      page.getByRole('tab', { name: 'Shared with me' }),
    ).toHaveAttribute('aria-selected', 'true');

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
    const slug = await createArtifact(context, 'Palette modal artifact');
    await page.goto(`/a/${slug}`);

    // Open the share dialog (a modal capturing input).
    await page.getByRole('button', { name: 'Share', exact: true }).click();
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
  test('table view: sort by title, multi-select, bulk move to folder, persistence', async ({ page }) => {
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
    await page.getByRole('button', { name: '☰ Table view' }).click();
    const table = page.getByTestId('gallery-table');
    await expect(table).toBeVisible();

    // Sorting by title re-orders the rows (desc by default "updated" first; click Title).
    await page.getByRole('button', { name: 'Title' }).click();
    const titleHeader = page.getByRole('columnheader', { name: /Title/ });
    await expect(titleHeader).toHaveAttribute('aria-sort', 'ascending');
    const firstRow = table.locator('tbody tr').first();
    await expect(firstRow).toContainText('Alpha bulk artifact');

    // Toggle the sort direction with a second click.
    await page.getByRole('button', { name: 'Title' }).click();
    await expect(titleHeader).toHaveAttribute('aria-sort', 'descending');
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

    // The table view preference persists across a reload.
    await page.reload();
    await expect(page.getByTestId('gallery-table')).toBeVisible();
    await expect(page.getByRole('button', { name: '☰ Table view' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('table view: bulk add a tag to selected artifacts', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'gallery-tag@example.com');
    const slug = await createArtifact(context, 'Tagged artifact', '# Tag me');

    await page.goto('/');
    await page.getByRole('button', { name: '☰ Table view' }).click();
    await page.getByRole('checkbox', { name: 'Select Tagged artifact' }).check();
    await page.getByTestId('bulk-action-bar').getByLabel('Add tag to selection').fill('enterprise');
    await page.getByTestId('bulk-action-bar').getByRole('button', { name: 'Add tag' }).click();

    await expect(page.getByTestId('toast').first()).toContainText('Tagged 1 artifact with #enterprise');
    await expect(page.getByRole('cell', { name: '#enterprise' })).toBeVisible();

    // The tag filter finds it too.
    await page.getByLabel('Filter by tag').fill('enterprise');
    await expect(page.getByRole('link', { name: 'Tagged artifact' })).toBeVisible();
    expect(slug).toBeTruthy();
  });

  test('scope tabs support roving tabindex with ArrowRight/ArrowLeft', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'gallery-tabs@example.com');
    await page.goto('/');

    const tablist = page.getByRole('tablist', { name: 'Artifact scopes' });
    const owned = tablist.getByRole('tab', { name: 'Owned' });
    const shared = tablist.getByRole('tab', { name: 'Shared with me' });

    await owned.focus();
    await expect(owned).toBeFocused();
    await expect(owned).toHaveAttribute('aria-selected', 'true');
    await expect(shared).toHaveAttribute('tabIndex', '-1');

    // ArrowRight moves focus and selects the next tab (selection follows focus).
    await page.keyboard.press('ArrowRight');
    await expect(shared).toBeFocused();
    await expect(shared).toHaveAttribute('aria-selected', 'true');
    await expect(owned).toHaveAttribute('aria-selected', 'false');
    await expect(page).toHaveURL(/scope=shared/);

    // ArrowLeft wraps back to the first tab.
    await page.keyboard.press('ArrowLeft');
    await expect(owned).toBeFocused();
    await expect(owned).toHaveAttribute('aria-selected', 'true');
  });

  test('empty gallery shows onboarding with an MCP snippet; filters show a clear action', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'empty-gallery@example.com');
    // Headless Chromium needs explicit clipboard permission for the snippet copy button.
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP_ORIGIN });
    await page.goto('/');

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
    await expect(empty).toContainText('No matches for these filters');
    await empty.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.getByLabel('Search artifacts')).toHaveValue('');
    await expect(empty).toContainText('Nothing published yet');
  });

  test('grid view renders refined cards with badges and relative timestamps', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'grid-cards@example.com');
    await createArtifact(context, 'Grid card artifact', '# Grid card');
    await page.goto('/');

    await expect(page.getByRole('button', { name: '▦ Grid view' })).toHaveAttribute('aria-pressed', 'true');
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

    // Table view shows skeleton rows instead.
    await page.getByRole('button', { name: '☰ Table view' }).click();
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
  test('focus mode: f hides the app chrome and Escape restores it', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'focus-mode@example.com');
    const slug = await createArtifact(context, 'Focus canvas', '# Focus mode content');
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: 'Focus canvas' })).toBeVisible();

    // Enter focus mode with `f`.
    await page.keyboard.press('f');
    await expect(page.getByTestId('exit-focus')).toBeVisible();
    await expect(page.locator('header[data-app-header]')).toBeHidden();
    await expect(page.locator('footer[data-app-footer]')).toBeHidden();
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeHidden();

    // Escape restores the chrome.
    await page.keyboard.press('Escape');
    await expect(page.locator('header[data-app-header]')).toBeVisible();
    await expect(page.getByTestId('exit-focus')).toHaveCount(0);

    // The floating pill restores too.
    await page.keyboard.press('f');
    await page.getByTestId('exit-focus').click();
    await expect(page.locator('header[data-app-header]')).toBeVisible();
  });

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
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('toggle-details-bar').click();
    await page.getByLabel('Tags (comma separated)').fill('ux');
    await page.getByRole('button', { name: 'Save tags' }).click();
    const toast = page.getByTestId('toast').first();
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Tags saved.');
    await expect(toast).toHaveAttribute('role', 'status');
  });

  test('mobile (390×844): focus mode fills the viewport with the exit pill', async ({ browser }) => {
    const context = await browser.newContext({ viewport: MOBILE_VIEWPORT });
    const page = await context.newPage();
    await signIn(context, 'mobile-focus@example.com');
    const slug = await createArtifact(context, 'Mobile focus', '# Mobile focus');
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: 'Mobile focus' }).first()).toBeVisible();

    await page.keyboard.press('f');
    await expect(page.getByTestId('exit-focus')).toBeVisible();
    await expect(page.locator('header[data-app-header]')).toBeHidden();
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('header[data-app-header]')).toBeVisible();
    await context.close();
  });
});

test.describe('themes + operator console (UI-UX U6)', () => {
  test('theme switching persists across reloads with data-theme applied before hydration', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'theme-user@example.com');
    await page.goto('/settings');
    const appearance = page.getByTestId('appearance-section');
    await expect(appearance).toBeVisible();

    // Dark theme from the Appearance card applies immediately. The radio input is
    // visually hidden (sr-only), so drive its visible label instead.
    await appearance.locator('label[for="theme-dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

    // High contrast, then light, verifying each applies.
    await appearance.locator('label[for="theme-high-contrast"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'high-contrast');
    await appearance.locator('label[for="theme-light"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Reload with dark stored: the boot script applies it before hydration (no flash).
    await appearance.locator('label[for="theme-dark"]').click();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const early = await page.evaluate(
      () =>
        new Promise<string | undefined>((resolve) => {
          requestAnimationFrame(() => resolve(document.documentElement.dataset.theme));
        }),
    );
    expect(early).toBe('dark');
    await expect(page.getByTestId('appearance-section').getByRole('radio', { name: 'Dark' })).toBeChecked();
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
    await expect(page.getByRole('link', { name: 'Acme Artifacts' })).toBeVisible();

    // Reset branding for the remaining suites.
    const reset = await context.request.put('/api/v1/admin/policies', {
      data: { BRAND_NAME: 'Curio', BRAND_BANNER_TEXT: '', BRAND_BANNER_TONE: 'neutral' },
      headers: { origin: APP_ORIGIN },
    });
    expect(reset.ok()).toBeTruthy();
  });
});

test.describe('OpenCode design language in the browser (D1–D5)', () => {
  /** Every element with a non-zero corner radius on the current page. */
  async function roundedOffenders(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      // Native widgets (checkbox/radio/file/select) are painted by the browser, not CSS.
      const skipped = new Set(['input', 'select', 'textarea', 'option', 'iframe', 'svg', 'rect', 'path', 'circle']);
      const offenders: string[] = [];
      for (const element of Array.from(document.querySelectorAll('*'))) {
        const tag = element.tagName.toLowerCase();
        if (skipped.has(tag)) continue;
        const radius = getComputedStyle(element).borderRadius;
        if (radius !== '' && radius !== '0px') {
          const className = typeof element.className === 'string' ? element.className.slice(0, 60) : '';
          offenders.push(`${tag} [${className}] => ${radius}`);
        }
      }
      return offenders;
    });
  }

  /** Computed style of the first match, read from the live page. */
  async function styleOf(page: Page, selector: string): Promise<{ radius: string; fontFamily: string; fontWeight: string }> {
    return page.evaluate((sel) => {
      const element = document.querySelector(sel);
      if (!element) throw new Error(`Missing element: ${sel}`);
      const style = getComputedStyle(element);
      return { radius: style.borderRadius, fontFamily: style.fontFamily, fontWeight: style.fontWeight };
    }, selector);
  }

  test('primary actions are monochrome inverted ink in light and dark', async ({ page }) => {
    await signIn(page.context(), 'opencode-ink@example.com');
    await page.goto('/');
    const cta = page.getByRole('button', { name: 'New artifact' });

    // Default dark: #fafafa fill / #0c0c0c text.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(cta).toHaveCSS('background-color', 'rgb(250, 250, 250)');
    await expect(cta).toHaveCSS('color', 'rgb(12, 12, 12)');
    await expect(cta).toHaveCSS('border-radius', '0px');

    // Light: #161616 fill / #ffffff text.
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'light'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(cta).toHaveCSS('background-color', 'rgb(22, 22, 22)');
    await expect(cta).toHaveCSS('color', 'rgb(255, 255, 255)');
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'dark'));
  });

  test('display headings are monospace at weight 400 and nothing is rounded', async ({ page }) => {
    await signIn(page.context(), 'opencode-type@example.com');
    await page.goto('/');
    const heading = await styleOf(page, 'h1');
    expect(heading.fontFamily.toLowerCase()).toContain('mono');
    expect(heading.fontWeight).toBe('400');
    expect(heading.radius).toBe('0px');
    expect(await roundedOffenders(page)).toEqual([]);

    // Cards, controls, and the dialogs keep sharp 0px corners too.
    await page.getByRole('button', { name: 'Open command palette (Ctrl+K)' }).click();
    await expect(page.getByTestId('command-palette')).toBeVisible();
    await expect(page.getByTestId('command-palette')).toHaveCSS('border-radius', '0px');
    expect(await roundedOffenders(page)).toEqual([]);
    await page.keyboard.press('Escape');

    await page.goto('/settings');
    expect(await roundedOffenders(page)).toEqual([]);
  });

  test('loads zero third-party requests across the app shell and pages', async ({ page }) => {
    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await signIn(page.context(), 'opencode-offline@example.com');
    const slug = await createArtifact(page.context(), 'Offline shell artifact');

    for (const route of ['/', '/settings', '/confirmations', `/a/${slug}`, '/admin', '/auth/signin']) {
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
