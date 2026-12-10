import { expect, test, type Locator, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * WEB-6 settings surface: capability approvals for both `storage` and `ai.complete`
 * (RT-4), the opt-in comment notification preference (EM-2), and the API token form layout.
 */

const STORAGE_HTML = `<div id="out">waiting</div>
<script>
window.addEventListener('curio:ready', async function () {
  var out = document.getElementById('out');
  try {
    await window.curio.storage.set('approval-key', 'value');
    out.textContent = 'stored';
  } catch (error) {
    out.textContent = 'error';
  }
}, { once: true });
</script>`;

const AI_HTML = `<div id="out">idle</div>
<script>
window.addEventListener('curio:ready', async function () {
  var out = document.getElementById('out');
  try {
    await window.curio.ai.complete({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });
    out.textContent = 'done';
  } catch (error) {
    out.textContent = 'error';
  }
}, { once: true });
</script>`;

async function grantConsent(page: Page, testId: 'storage-consent' | 'ai-consent'): Promise<void> {
  const prompt = page.getByTestId(testId);
  await expect(prompt).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`${testId}-allow`).click();
  await expect(prompt).toHaveCount(0);
}

function storageConsentKey(slug: string, version = 1): string {
  return `curio.storage.consent.${slug}.${version}`;
}

function aiConsentKey(slug: string, version = 1): string {
  return `curio.ai.consent.${slug}.${version}`;
}

/** Viewport-relative edges of one element, in CSS pixels. */
interface Rect {
  x: number;
  y: number;
  right: number;
  bottom: number;
}

function rectOf(locator: Locator): Promise<Rect> {
  return locator.evaluate((element) => {
    const { x, y, right, bottom } = element.getBoundingClientRect();
    return { x, y, right, bottom };
  });
}

test.describe('settings: capability approvals (RT-4, WEB-6)', () => {
  test('lists and revokes storage and ai.complete approvals', async ({ context, page }) => {
    await signIn(context, 'settings-approvals@example.com');

    const storageArtifact = await createArtifact(context.request, {
      title: 'Storage sandbox',
      type: 'text/html',
      content: STORAGE_HTML,
      capabilities: ['storage'],
      storage_mode: 'shared',
    });
    await page.goto(`/a/${storageArtifact.slug}`);
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await grantConsent(page, 'storage-consent');
    expect(await page.evaluate((key) => window.localStorage.getItem(key), storageConsentKey(storageArtifact.slug))).toBe(
      'allow',
    );

    const aiArtifact = await createArtifact(context.request, {
      title: 'AI sandbox',
      type: 'text/html',
      content: AI_HTML,
      capabilities: ['ai.complete'],
    });
    await page.goto(`/a/${aiArtifact.slug}`);
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await grantConsent(page, 'ai-consent');
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBe('allow');

    // Settings shows both approvals, each with its capability badge.
    await page.goto('/settings');
    const rows = page.getByTestId('approval-row');
    await expect(rows).toHaveCount(2);
    const storageRow = page.locator(`[data-testid="approval-row"][data-capability="storage"]`);
    const aiRow = page.locator(`[data-testid="approval-row"][data-capability="ai.complete"]`);
    await expect(storageRow).toContainText(storageArtifact.slug);
    await expect(storageRow.getByTestId('approval-capability')).toHaveText('storage');
    await expect(aiRow).toContainText(aiArtifact.slug);
    await expect(aiRow.getByTestId('approval-capability')).toHaveText('ai.complete');

    // Revoking the storage approval clears the browser grant and the row only.
    await storageRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(storageRow).toHaveCount(0);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), storageConsentKey(storageArtifact.slug))).toBeNull();
    await expect(aiRow).toHaveCount(1);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBe('allow');

    // Revoking the AI approval clears it too.
    await aiRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(aiRow).toHaveCount(0);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBeNull();
    await expect(page.getByTestId('approvals-empty')).toBeVisible();
  });
});

test.describe('settings: notification preferences (EM-2, WEB-6)', () => {
  test('persists the opt-in comment notification preference', async ({ context, page }) => {
    await signIn(context, 'settings-notify@example.com');
    await page.goto('/settings');

    const toggle = page.getByTestId('comment-notifications-toggle');
    await expect(toggle).not.toBeChecked();

    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect(page.getByRole('status')).toContainText('Comment notification emails are on');

    // Persisted server-side, not just in the component.
    const stored = await context.request.get(`${APP_ORIGIN}/api/v1/preferences`);
    expect(stored.status()).toBe(200);
    expect((await stored.json()) as { comment_notifications: boolean }).toEqual({ comment_notifications: true });

    await page.reload();
    await expect(page.getByTestId('comment-notifications-toggle')).toBeChecked();

    await page.getByTestId('comment-notifications-toggle').uncheck();
    const cleared = await context.request.get(`${APP_ORIGIN}/api/v1/preferences`);
    expect((await cleared.json()) as { comment_notifications: boolean }).toEqual({ comment_notifications: false });
  });
});

test.describe('settings: API token form field alignment', () => {
  const DESKTOP = { width: 1280, height: 900 };
  const MOBILE = { width: 375, height: 740 };
  /** Allowed vertical drift between the side-by-side fields, in CSS pixels. */
  const ALIGNMENT_TOLERANCE = 2;

  test('aligns the expiry and artifact restriction fields side by side and fits them on a narrow screen', async ({
    page,
    context,
  }) => {
    await signIn(context, 'settings-token-form@example.com');
    await page.setViewportSize(DESKTOP);
    await page.goto('/settings');

    const expiryInput = page.locator('#token-expiry');
    const scopeInput = page.locator('#token-artifact-scope');
    const expiryLabel = page.locator('label[for="token-expiry"]');
    const scopeLabel = page.locator('label[for="token-artifact-scope"]');
    const hint = page.locator('#token-artifact-scope-help');

    // Label → input and hint → input associations are preserved by the layout.
    await expect(page.getByLabel('Expires (optional)')).toHaveAttribute('id', 'token-expiry');
    await expect(page.getByLabel('Only these artifacts (optional)')).toHaveAttribute('id', 'token-artifact-scope');
    await expect(scopeInput).toHaveAttribute('aria-describedby', 'token-artifact-scope-help');
    await expect(hint).toBeVisible();

    // Desktop: the fields sit side by side and their labels and inputs line up — the hint under
    // the artifact restriction field no longer lifts that field above the expiry field.
    const [expiry, scope, expiryLabelBox, scopeLabelBox, hintBox] = await Promise.all([
      rectOf(expiryInput),
      rectOf(scopeInput),
      rectOf(expiryLabel),
      rectOf(scopeLabel),
      rectOf(hint),
    ]);
    expect(scope.x).toBeGreaterThanOrEqual(expiry.right);
    expect(Math.abs(expiryLabelBox.y - scopeLabelBox.y)).toBeLessThanOrEqual(ALIGNMENT_TOLERANCE);
    expect(Math.abs(expiry.y - scope.y)).toBeLessThanOrEqual(ALIGNMENT_TOLERANCE);
    expect(Math.abs(expiry.bottom - scope.bottom)).toBeLessThanOrEqual(ALIGNMENT_TOLERANCE);

    // The hint stays under its own field: directly below the input, within that field's column.
    expect(hintBox.y).toBeGreaterThanOrEqual(scope.bottom);
    expect(hintBox.x).toBeGreaterThanOrEqual(scope.x);
    expect(hintBox.right).toBeLessThanOrEqual(scope.right + 1);

    // Narrow screen: the fields stack and both inputs plus the hint stay inside the viewport
    // without making the page scroll horizontally.
    await page.setViewportSize(MOBILE);
    await expect(scopeInput).toBeVisible();
    await expect(hint).toBeVisible();
    const [narrowExpiry, narrowScope, narrowHint] = await Promise.all([
      rectOf(expiryInput),
      rectOf(scopeInput),
      rectOf(hint),
    ]);
    expect(narrowScope.y).toBeGreaterThanOrEqual(narrowExpiry.bottom);
    expect(narrowHint.y).toBeGreaterThanOrEqual(narrowScope.bottom);
    for (const box of [narrowExpiry, narrowScope, narrowHint]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(MOBILE.width);
    }
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth, 'page should not scroll horizontally').toBeLessThanOrEqual(overflow.clientWidth);
  });
});

test.describe('duplicate action (LC-7)', () => {
  test('duplicates an owned artifact from the artifact page', async ({ context, page }) => {
    await signIn(context, 'settings-duplicate@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Duplicate me',
      type: 'text/markdown',
      content: '# Copy source\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByTestId('duplicate-artifact').click();
    await expect(page).toHaveURL(/\/a\/[a-z0-9-]+$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Duplicate me (copy)' })).toBeVisible({ timeout: 15_000 });
    expect(page.url()).not.toContain(`/a/${artifact.slug}`);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Sticky jump nav, live list filters, and toast feedback                                           */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Requirement codes (`AC-7`, `CM-8`, `RT-7`…) rendered on the page: every text node plus the
 * copy-bearing attributes (labels, titles, placeholders, alt text). Standards such as SHA-256
 * are not requirement codes.
 */
async function renderedPrdTags(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const CODE = /(?<![\w$-])([A-Z][A-Z0-9]*)-(\d+)(?![\w-])/g;
    const STANDARDS = new Set(['SHA', 'UTF', 'ISO', 'AES', 'TLS', 'RFC', 'IEC', 'ECMA']);
    const NOT_RENDERED = 'script, style, noscript, template, [hidden], [aria-hidden="true"]';
    const COPY_ATTRIBUTES = [
      'aria-label',
      'aria-description',
      'aria-placeholder',
      'aria-roledescription',
      'aria-valuetext',
      'title',
      'placeholder',
      'alt',
    ];
    const texts: string[] = [document.title];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent && !parent.closest(NOT_RENDERED)) texts.push(node.nodeValue ?? '');
    }
    const elements = document.querySelectorAll(COPY_ATTRIBUTES.map((attribute) => `[${attribute}]`).join(','));
    for (const element of elements) {
      for (const attribute of COPY_ATTRIBUTES) {
        const value = element.getAttribute(attribute);
        if (value) texts.push(value);
      }
    }
    const tags = new Set<string>();
    for (const text of texts) {
      for (const match of text.matchAll(CODE)) {
        if (!STANDARDS.has(match[1]!)) tags.add(`${match[1]}-${match[2]}`);
      }
    }
    return [...tags].sort();
  });
}

interface ToastExpectation {
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
}

/**
 * Asserts one toast, then empties the toast stack. A toast sits over the bottom-right corner,
 * where it could block a later click — and, once hovered, never auto-dismiss — so the flow
 * acknowledges every notification before moving on.
 */
async function expectToast(page: Page, expected: ToastExpectation): Promise<void> {
  const toast = page
    .getByTestId('toast')
    .filter({ has: page.locator('p', { hasText: expected.title }) })
    .last();
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute('data-tone', expected.tone);
  // Warnings and failures are announced assertively; everything else politely.
  await expect(toast).toHaveAttribute(
    'role',
    expected.tone === 'danger' || expected.tone === 'warning' ? 'alert' : 'status',
  );
  await expect(toast.locator('p').first()).toHaveText(expected.title);
  if (expected.description) await expect(toast.locator('p').nth(1)).toHaveText(expected.description);
  const hide = page.getByTestId('toast').getByRole('button', { name: 'Hide notification' });
  while ((await hide.count()) > 0) await hide.first().click();
  // Park the pointer away from the toast corner so the next toast is never paused by hover.
  await page.mouse.move(0, 0);
}

/** Vertical distance between an element's top and the bottom of the sticky chrome (header + jump nav). */
function distanceBelowStickyChrome(page: Page, selector: string): Promise<number> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    const header = document.querySelector('[data-app-header]');
    const nav = document.querySelector<HTMLElement>('[data-testid="section-jump-nav"]');
    if (!element || !header || !nav) return Number.POSITIVE_INFINITY;
    const chromeBottom = header.getBoundingClientRect().bottom + nav.offsetHeight;
    return Math.round(Math.abs(element.getBoundingClientRect().top - chromeBottom));
  }, selector);
}

test.describe('settings: sticky jump nav, live list filters, and toast feedback', () => {
  test('the jump nav stays pinned under the header; API tokens and sessions filter live; mutations report through toasts', async ({
    page,
    context,
  }) => {
    const email = 'settings-jump-filter@example.com';
    await signIn(context, email);
    // A short viewport keeps the page scrollable from the first paint.
    await page.setViewportSize({ width: 1280, height: 560 });
    await page.goto('/settings');
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

    // No requirement code reaches the screen, in rendered text or in a label, title, or
    // placeholder; the scan is live, since a code injected into the page is reported.
    expect(await renderedPrdTags(page)).toEqual([]);
    await page.evaluate(() => {
      const probe = document.createElement('p');
      probe.id = 'prd-scan-probe';
      probe.textContent = 'Probe copy (RT-7)';
      document.body.append(probe);
    });
    expect(await renderedPrdTags(page)).toEqual(['RT-7']);
    await page.evaluate(() => document.getElementById('prd-scan-probe')?.remove());

    const nav = page.getByTestId('section-jump-nav');
    const tokensLink = nav.getByTestId('section-jump-nav-tokens-section');
    await expect(nav).toHaveAttribute('aria-label', 'Settings sections');
    await expect(tokensLink).toHaveAttribute('href', '#tokens-section');
    await expect(page.locator('#tokens-section')).toHaveCount(1);

    // Two real tokens, each created through the form and announced by a toast.
    const tokenList = page.getByTestId('active-tokens-list');
    await expect(tokenList).toContainText('No active API tokens.');
    for (const label of ['e2e-jump-nav-alpha', 'e2e-jump-nav-beta']) {
      await page.locator('#token-name').fill(label);
      await page.getByRole('button', { name: 'Create token' }).click();
      await expectToast(page, {
        title: 'API token created',
        description: `Created API token "${label}". Copy it now — it is shown once.`,
        tone: 'success',
      });
      await page.getByRole('button', { name: 'I saved it' }).click();
    }
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(2);
    // The jump nav's badge follows the live list.
    await expect(tokensLink).toContainText('2');

    // Live filtering: the list narrows as the operator types and counts what it shows.
    const tokenFilter = page.getByLabel('Filter API tokens');
    const tokenCount = page.getByTestId('token-filter-count');
    await expect(tokenCount).toHaveText('2 tokens');
    await tokenFilter.fill('alpha');
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(1);
    await expect(tokenList.getByTestId('active-token-row')).toContainText('e2e-jump-nav-alpha');
    await expect(tokenCount).toHaveText('1 of 2 tokens match');
    // Labels, prefixes, and scopes all take part in the match.
    await tokenFilter.fill('curio:read');
    await expect(tokenCount).toHaveText('2 of 2 tokens match');
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(2);
    await tokenFilter.fill('no-such-token');
    await expect(tokenList).toContainText('No tokens match');
    await tokenList.getByRole('button', { name: 'Clear filter' }).click();
    await expect(tokenFilter).toHaveValue('');
    await expect(tokenCount).toHaveText('2 tokens');
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(2);
    // The clear button inside the field resets it in one tap.
    await tokenFilter.fill('beta');
    await expect(tokenCount).toHaveText('1 of 2 tokens match');
    await page.getByRole('button', { name: 'Clear the token filter' }).click();
    await expect(tokenFilter).toHaveValue('');
    await expect(tokenCount).toHaveText('2 tokens');
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(2);

    // A mutation reports through a toast and an inline notice next to the list.
    await tokenList
      .getByTestId('active-token-row')
      .filter({ hasText: 'e2e-jump-nav-alpha' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    const dialog = page.getByTestId('revoke-token-dialog');
    await expect(dialog).toContainText('e2e-jump-nav-alpha');
    // The modal hides the rest of the page from assistive tech, so its own copy is what is scanned.
    expect(await renderedPrdTags(page)).toEqual([]);
    await dialog.getByTestId('revoke-token-confirm').click();
    await expect(dialog).toHaveCount(0);
    await expectToast(page, {
      title: 'API token revoked.',
      description: 'Revoked API token "e2e-jump-nav-alpha".',
      tone: 'info',
    });
    await expect(page.getByTestId('tokens-feedback')).toContainText('Revoked API token "e2e-jump-nav-alpha".');
    await expect(tokenList.getByTestId('active-token-row')).toHaveCount(1);
    await expect(tokenList).toContainText('e2e-jump-nav-beta');
    await expect(tokensLink).toContainText('1');

    // Sessions filter live as well: a second real session for this account appears after a
    // reload, and the filter narrows the rows to this device.
    const second = await context.request.post('/auth/local-login', { data: { email } });
    expect(second.status()).toBe(200);
    await page.reload();
    const sessionRows = page.getByTestId('active-sessions-list').getByTestId('active-session-row');
    await expect(sessionRows).toHaveCount(2);
    const sessionFilter = page.getByLabel('Filter active sessions');
    const sessionCount = page.getByTestId('session-filter-count');
    await expect(sessionCount).toHaveText('2 sessions');
    await sessionFilter.fill('this device');
    await expect(sessionCount).toHaveText('1 of 2 sessions match');
    await expect(sessionRows).toHaveCount(1);
    await expect(sessionRows).toContainText('This device');
    // The sign-in method is searchable too.
    await sessionFilter.fill('local');
    await expect(sessionCount).toHaveText('2 of 2 sessions match');
    await page.getByRole('button', { name: 'Clear the session filter' }).click();
    await expect(sessionCount).toHaveText('2 sessions');
    await expect(sessionRows).toHaveCount(2);

    // Sticky: the page scrolls under the nav while the bar stays pinned directly below the header.
    const header = page.locator('header[data-app-header]');
    const headerHeight = await header.evaluate((element) => Math.round(element.getBoundingClientRect().height));
    await page.evaluate(() => window.scrollTo(0, 480));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(async () => Math.round((await nav.boundingBox())?.y ?? -1)).toBe(headerHeight);

    // Jump: the Tokens link is a real anchor. Clicking it sets the hash, marks the link current,
    // and scrolls the section until it sits exactly under the sticky chrome.
    await tokensLink.click();
    await expect(page).toHaveURL(/\/settings#tokens-section$/);
    await expect(tokensLink).toHaveAttribute('aria-current', 'location');
    await expect.poll(() => distanceBelowStickyChrome(page, '#tokens-section')).toBeLessThanOrEqual(2);

    // Scroll spy: at the very bottom of the page the last section is the current one.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(nav.getByTestId('section-jump-nav-aliases-section')).toHaveAttribute('aria-current', 'location');
  });
});

