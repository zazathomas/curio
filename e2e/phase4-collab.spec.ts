/**
 * Phase 4 E2E suite (M23 -> M29).
 *
 * One describe block per milestone so a failure names the milestone that regressed. The
 * suite drives the real UI against the real server; no route mocking and no external
 * network (M29 asserts that separately).
 */

import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, signIn } from './helpers';

const MEDIA_MOBILE = { width: 390, height: 844 };
void MEDIA_MOBILE;

async function newMarkdown(page: Page, title: string, content: string): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: 'New artifact' }).click();
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Content').fill(content);
  await page.getByRole('button', { name: 'Create artifact' }).click();
  await expect(page).toHaveURL(/\/a\//);
  return new URL(page.url()).pathname.split('/')[2] ?? '';
}

test.describe('M23 time-bounded (JIT) grants', () => {
  test('owner issues a 24-hour grant and sees the sharp expiry badge', async ({ page, context }) => {
    await signIn(context, 'jit-ui-owner@example.com');
    const slug = await newMarkdown(page, 'JIT brief', '# JIT brief\n');

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await page.getByLabel('Invite by email').fill('jit-ui-viewer@example.com');
    await page.getByTestId('share-duration').click();
    await page.getByRole('menuitem', { name: '24 hours' }).click();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();

    const badge = page.getByTestId('grant-expiry-badge').first();
    await expect(badge).toBeVisible();
    await expect(badge).toContainText(/EXPIRES IN (23|24)H/);

    // The deadline is persisted server-side, not just painted in the dialog.
    const sharing = await context.request.get(`/api/v1/artifacts/${slug}/sharing`);
    expect(sharing.ok()).toBeTruthy();
    const body = (await sharing.json()) as { grants: { principal: string; expires_at: number | null }[] };
    const grant = body.grants.find((entry) => entry.principal === 'jit-ui-viewer@example.com');
    expect(typeof grant?.expires_at).toBe('number');
    expect((grant?.expires_at ?? 0) - Date.now()).toBeGreaterThan(23 * 3600 * 1000);
  });

  test('inspect drawer summarizes lapsing access windows', async ({ page, context }) => {
    await signIn(context, 'jit-inspect-owner@example.com');
    const slug = await newMarkdown(page, 'JIT inspect', '# JIT inspect\n');
    const issued = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['jit-inspect-viewer@example.com'], role: 'viewer', expires_in_hours: 48 },
      headers: { origin: APP_ORIGIN },
    });
    expect(issued.ok(), await issued.text()).toBeTruthy();

    await page.goto(`/a/${slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: /Inspect artifact/ }).click();
    await expect(page.getByTestId('inspect-drawer')).toBeVisible();
    await expect(page.getByTestId('inspect-expiring-summary')).toContainText('lapse within 7 days');
    await expect(page.getByTestId('inspect-drawer')).toContainText(/EXPIRES IN (1|2)D/);
  });
});

/** Create an API token bound to the current browser session's user. */
/** Grouped toolbar controls (Edit, Activity, …) live behind the single More menu. */
async function clickMoreItem(page: Page, testId: string): Promise<void> {
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId(testId).click();
}

async function tokenFor(page: Page, scopes: string[]): Promise<string> {
  const response = await page.request.post('/api/v1/tokens', {
    data: { name: 'phase4-e2e', scopes },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** Minimal MCP client (initialize + tools/call) for the agent-side assertions. */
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

test.describe('M24 staged edit proposals', () => {
  test('contributor proposes in the UI and the owner accepts the diff into v2', async ({ page, context, browser }) => {
    await signIn(context, 'prop-ui-owner@example.com');
    const slug = await newMarkdown(page, 'Proposal target', '# v1 baseline\n');

    // Invite a contributor, then let them activate the grant by signing in.
    const invited = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['prop-ui-contrib@example.com'], role: 'contributor' },
      headers: { origin: APP_ORIGIN },
    });
    expect(invited.ok(), await invited.text()).toBeTruthy();

    const contributorContext = await browser.newContext();
    const contributorPage = await contributorContext.newPage();
    await signIn(contributorContext, 'prop-ui-contrib@example.com');
    await contributorPage.goto(`/a/${slug}`);
    await expect(contributorPage.locator('h1').first()).toHaveText('Proposal target');
    // A contributor never gets the direct publish path; proposing lives in the More menu.
    await contributorPage.getByTestId('artifact-more-menu').click();
    await expect(contributorPage.getByTestId('propose-edit')).toBeVisible();
    await contributorPage.getByTestId('propose-edit').click();
    await expect(contributorPage.getByTestId('proposals-drawer')).toBeVisible();
    await contributorPage.getByLabel('Title').last().fill('Sharper opening');
    await contributorPage.getByLabel('Proposed content').fill('# v2 from the proposal\n');
    await contributorPage.getByRole('button', { name: 'Stage proposal' }).click();
    await expect(contributorPage.getByTestId('proposals-drawer')).toContainText('Sharper opening');
    await contributorContext.close();

    // The owner sees the badge, reviews the diff, and merges.
    await page.goto(`/a/${slug}`);
    await expect(page.getByTestId('proposals-button')).toContainText('(1)');
    await page.getByTestId('proposals-button').click();
    await expect(page.getByTestId('proposal-diff')).toContainText('v2 from the proposal');
    await page.getByTestId('proposal-accept').click();
    await expect(page.getByText(/v2$/).first()).toBeVisible({ timeout: 15_000 });
    const latest = await context.request.get(`/api/v1/artifacts/${slug}`);
    const body = (await latest.json()) as { current_version: number; version: { content: string } };
    expect(body.current_version).toBe(2);
    expect(body.version.content).toContain('v2 from the proposal');
  });

  test('agent_proposal_lock stages an agent patch and the owner merges it to v2', async ({ page, context }) => {
    await signIn(context, 'lock-ui-owner@example.com');
    const slug = await newMarkdown(page, 'Locked brief', '# locked v1\n');

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await page.getByTestId('share-advanced').locator('summary').click();
    await page.getByTestId('proposal-lock-toggle').check();
    await page.getByTestId('view-artifact-button').click();

    const token = await tokenFor(page, ['curio:read', 'curio:write']);
    const mcp = mcpClient(APP_ORIGIN, token);
    await mcp.init('lock-e2e');
    const patched = await mcp.call('tools/call', {
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: '# locked v1', replace: '# locked v1 + agent' }],
      },
    });
    expect((patched.structuredContent as { status?: string }).status).toBe('proposal_created');

    // v1 is untouched until a human merges.
    const stillV1 = await context.request.get(`/api/v1/artifacts/${slug}`);
    expect(((await stillV1.json()) as { current_version: number }).current_version).toBe(1);

    await page.goto(`/a/${slug}`);
    await expect(page.getByTestId('proposals-button')).toContainText('(1)');
    await page.getByTestId('proposals-button').click();
    await expect(page.getByTestId('proposal-diff')).toContainText('+ agent');
    await page.getByTestId('proposal-accept').click();

    const merged = await context.request.get(`/api/v1/artifacts/${slug}`);
    const body = (await merged.json()) as { current_version: number; version: { content: string } };
    expect(body.current_version).toBe(2);
    expect(body.version.content).toContain('agent');
  });
});

test.describe('M25 mentions, reactions & activity', () => {
  test('@mention autocomplete, reaction chips, and the filtered activity timeline', async ({ page, context, browser }) => {
    await signIn(context, 'm25-owner@example.com');
    const slug = await newMarkdown(page, 'M25 discussion', '# M25 discussion\n');
    const invited = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['m25-grantee@example.com'], role: 'contributor' },
      headers: { origin: APP_ORIGIN },
    });
    expect(invited.ok(), await invited.text()).toBeTruthy();

    const granteeContext = await browser.newContext();
    const granteePage = await granteeContext.newPage();
    await signIn(granteeContext, 'm25-grantee@example.com');

    // Owner mentions the grantee through the composer's @ autocomplete.
    await page.goto(`/a/${slug}`);
    await page.getByRole('button', { name: /Comments/ }).click();
    const composer = page.getByRole('textbox', { name: 'Comment' });
    await composer.fill('Heads up @');
    await expect(page.getByTestId('mention-popover')).toBeVisible();
    await page.getByRole('option', { name: /m25-grantee@example.com/ }).click();
    await expect(composer).toHaveValue(/@m25-grantee@example\.com/);
    await composer.fill('Heads up @m25-grantee@example.com — please review.');
    await page.getByRole('button', { name: 'Post comment' }).click();
    await expect(page.getByText('Heads up @m25-grantee@example.com — please review.')).toBeVisible();

    // The grantee sees the mention chip with no default emoji clutter, and can react via the picker.
    await granteePage.goto(`/a/${slug}`);
    await granteePage.getByRole('button', { name: /Comments/ }).click();
    await expect(granteePage.getByText('@m25-grantee@example.com', { exact: false }).first()).toBeVisible();
    await expect(granteePage.getByTestId('reaction-👍')).toHaveCount(0);
    await granteePage.getByTestId('add-reaction-trigger').first().click();
    await granteePage.getByTestId('reaction-👍').first().click();
    await expect(granteePage.getByTestId('reaction-👍').first()).toContainText('1');
    await expect(granteePage.getByTestId('reaction-👍').first()).toHaveAttribute('aria-pressed', 'true');
    await granteePage.getByTestId('reaction-👍').first().click();
    await expect(granteePage.getByTestId('reaction-👍')).toHaveCount(0);
    await granteePage.getByTestId('add-reaction-trigger').first().click();
    await granteePage.getByTestId('reaction-🚀').first().click();
    await expect(granteePage.getByTestId('reaction-🚀').first()).toContainText('1');
    await granteeContext.close();

    // Activity timeline: newest-first feed with working filter chips.
    await page.goto(`/a/${slug}`);
    await page.getByTestId('artifact-more-menu').click();
    await page.getByTestId('activity-button').click();
    await expect(page.getByTestId('activity-drawer')).toBeVisible();
    await expect(page.getByTestId('activity-timeline')).toContainText('Added a comment');
    await expect(page.getByTestId('activity-timeline')).toContainText(/Shared as contributor/);
    await page.getByTestId('activity-filter-comment').click();
    await expect(page.getByTestId('activity-timeline')).toContainText('Added a comment');
    await expect(page.getByTestId('activity-timeline')).not.toContainText(/Shared as contributor/);
    await page.getByTestId('activity-filter-access').click();
    await expect(page.getByTestId('activity-timeline')).toContainText(/Shared as contributor/);
  });
});

const SECTIONS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
const FILLER = Array.from({ length: 8 }, (_value, index) =>
  `Paragraph ${index + 1} of filler so the document is taller than the viewport.`,
);
// Tall enough that following a scroll is observable at 1440x900 and 390x844.
const LONG_DOC = [
  '# Follow me',
  '',
  'Intro paragraph for the follow test.',
  '',
  ...SECTIONS.flatMap((name) => [`## Section ${name}`, '', ...FILLER, '']),
].join('\n');

test.describe('M26 follow presenter & rich Markdown', () => {
  test('a collaborator chips in, follows the presenter, and stops with Escape', async ({ page, context, browser }) => {
    await signIn(context, 'follow-presenter@example.com');
    const slug = await newMarkdown(page, 'Follow doc', LONG_DOC);
    const invited = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['follow-follower@example.com'], role: 'editor' },
      headers: { origin: APP_ORIGIN },
    });
    expect(invited.ok(), await invited.text()).toBeTruthy();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await expect(page.getByTestId('markdown-collab-editor')).toBeVisible();

    const followerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const followerPage = await followerContext.newPage();
    await signIn(followerContext, 'follow-follower@example.com');
    await followerPage.goto(`/a/${slug}`);
    await clickMoreItem(followerPage, 'enter-edit-mode');
    await expect(followerPage.getByTestId('markdown-collab-editor')).toBeVisible();

    // Both peers publish presence; the follower clicks the presenter's chip.
    const chip = followerPage.getByTestId('collaborator-chip-follow-presenter@example.com');
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await chip.click();
    await expect(followerPage.getByTestId('follow-banner')).toContainText('FOLLOWING FOLLOW-PRESENTER');

    // The presenter navigates with the sticky outline; the follower follows automatically.
    await page.getByTestId('outline-entry').filter({ hasText: 'Section five' }).click();
    await expect
      .poll(
        () =>
          followerPage.evaluate(() => {
            const target = document.getElementById('section-five');
            if (!target) return 9999;
            return Math.abs(target.getBoundingClientRect().top);
          }),
        { timeout: 15_000 },
      )
      .toBeLessThan(320);

    await followerPage.keyboard.press('Escape');
    await expect(followerPage.getByTestId('follow-banner')).toHaveCount(0);
    await followerContext.close();
  });

  test('slash menu inserts a callout that persists and renders as a callout block', async ({ page, context }) => {
    await signIn(context, 'slash-owner@example.com');
    const slug = await newMarkdown(page, 'Slash doc', '# Slash doc\n\nFirst line.\n');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');

    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    await expect(page.getByTestId('slash-menu')).toBeVisible();
    await page.getByTestId('slash-item-callout-note').click();
    await expect(page.getByTestId('slash-menu')).toHaveCount(0);

    // The callout renders with its semantic bar inside the editor.
    await expect(editor.locator('[data-callout="note"]').first()).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Save named version' }).click();
    await expect
      .poll(async () => {
        const response = await context.request.get(`/api/v1/artifacts/${slug}`);
        const body = (await response.json()) as { version: { content: string } };
        return body.version.content;
      })
      // The TipTap Markdown serializer escapes the bracket (`\[!NOTE\]`); both forms are
      // recognised as a callout by the editor and the sanitized viewer.
      .toMatch(/\\?!NOTE\\?\]/);
  });

  test('selection toolbar posts an anchored comment and the outline jumps to a heading', async ({ page, context }) => {
    await signIn(context, 'select-owner@example.com');
    const slug = await newMarkdown(page, 'Selection doc', LONG_DOC);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor).toBeVisible();

    // Select a paragraph with a real (ProseMirror-managed) triple-click, then use the
    // bubble toolbar. A synthetic DOM range would be discarded by the editor's next redraw.
    await editor.locator('p').filter({ hasText: 'Paragraph 3 of filler' }).first().click({ clickCount: 3 });
    await expect(page.getByTestId('selection-toolbar')).toBeVisible();
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByTestId('selection-toolbar-input').fill('Anchored note from the bubble toolbar.');
    await page.getByRole('button', { name: 'Post', exact: true }).click();

    await expect(page.getByTestId('selection-toolbar')).toHaveCount(0);
    await page.getByRole('button', { name: /Comments/ }).click();
    await expect(page.getByText('Anchored note from the bubble toolbar.')).toBeVisible();
    await expect(page.getByTestId('comment-anchor').first()).toBeVisible();

    // Clicking the anchor chip locates and flashes the text in both edit and read-only modes.
    await page.getByTestId('comment-anchor').first().click();
    await expect(page.getByText('That anchor no longer matches')).toHaveCount(0);
    await clickMoreItem(page, 'exit-edit-mode');
    await expect(page.getByTestId('markdown-readonly-viewer')).toBeVisible();
    await page.getByTestId('comment-anchor').first().click();
    await expect(page.getByText('That anchor no longer matches')).toHaveCount(0);

    // Sticky outline: clicking an entry scrolls that section into view.
    await page.evaluate(() => window.scrollTo({ top: 0 }));
    await page.getByTestId('outline-entry').filter({ hasText: 'Section five' }).click();
    await expect
      .poll(() => page.evaluate(() => Math.abs(document.getElementById('section-five')?.getBoundingClientRect().top ?? 9999)))
      .toBeLessThan(220);
  });

  test('renders seeded bullet lists, numbered lists, code blocks, rules, and strikethrough in the collab editor', async ({
    page,
    context,
  }) => {
    await signIn(context, 'lists-owner@example.com');
    const markdown = [
      '# Release checklist',
      '',
      '- Verify sandbox headers',
      '- Rotate render tokens',
      '',
      '1. Run unit tests',
      '2. Run browser suite',
      '',
      '```ts',
      'export const ready = true;',
      '```',
      '',
      '---',
      '',
      'Legacy ~~workaround~~ removed.',
    ].join('\n');
    const slug = await newMarkdown(page, 'Release checklist', markdown);

    await page.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor).toBeVisible();

    await expect(editor.locator('ul li')).toHaveText(['Verify sandbox headers', 'Rotate render tokens'], {
      timeout: 15_000,
    });
    await expect(editor.locator('ol li')).toHaveText(['Run unit tests', 'Run browser suite']);
    await expect(editor.locator('pre code')).toContainText('export const ready = true;');
    await expect(editor.locator('hr')).toHaveCount(1);
    await expect(editor.locator('s')).toHaveText('workaround');

    // Saving a snapshot round-trips the list and block nodes without dropping them.
    await page.getByRole('button', { name: 'Save named version' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 15_000 });
    const latest = await context.request.get(`/api/v1/artifacts/${slug}`);
    const body = (await latest.json()) as { version: { content: string } };
    expect(body.version.content).toContain('- Verify sandbox headers');
    expect(body.version.content).toContain('1. Run unit tests');
    expect(body.version.content).toContain('```ts');
    expect(body.version.content).toContain('~~workaround~~');
  });

  test('renders Mermaid flowchart labels as pure SVG text after sanitization', async ({ page, context }) => {
    await signIn(context, 'mermaid-owner@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).click();
    await page.getByRole('button', { name: 'Mermaid diagram' }).click();
    await page.getByLabel('Title').fill('Mermaid labels');
    await page.getByLabel('Content').fill('flowchart LR\n  browser[Browser] --> server[Curio Server]\n');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\//);

    const figure = page.getByTestId('mermaid-figure');
    await expect(figure.locator('svg')).toBeVisible({ timeout: 15_000 });
    await expect(figure.locator('svg')).toContainText('Browser');
    await expect(figure.locator('svg')).toContainText('Curio Server');
    await expect(figure.locator('foreignObject')).toHaveCount(0);
  });

  test('defaults to read-only viewer and opens right-side formatting sidebar on Edit', async ({ page, context }) => {
    await signIn(context, 'edit-mode-owner@example.com');
    const slug = await newMarkdown(page, 'Read-first doc', '# Read-first doc\n\nInitial paragraph.\n');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);

    // Default view is read-only: sanitized viewer is shown, collab editor and formatting sidebar are not.
    await expect(page.getByTestId('markdown-readonly-viewer')).toBeVisible();
    await expect(page.getByTestId('markdown-collab-editor')).toHaveCount(0);
    await expect(page.getByTestId('markdown-formatting-sidebar')).toHaveCount(0);
    await page.getByTestId('artifact-more-menu').click();
    await expect(page.getByTestId('enter-edit-mode')).toBeVisible();

    // Clicking Edit enters edit mode and shows the right-side formatting sidebar.
    await page.getByTestId('enter-edit-mode').click();
    const editor = page.getByTestId('markdown-collab-editor');
    const sidebar = page.getByTestId('markdown-formatting-sidebar');
    await expect(editor).toBeVisible();
    await expect(sidebar).toBeVisible();

    // Sidebar is positioned to the right of the editor on desktop.
    const [edBox, sbBox] = await Promise.all([editor.boundingBox(), sidebar.boundingBox()]);
    expect(edBox && sbBox && sbBox.x >= edBox.x + edBox.width - 2).toBe(true);

    // Use formatting sidebar buttons: insert a bullet list item and a Note callout.
    await editor.locator('p').filter({ hasText: 'Initial paragraph.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.getByTestId('fmt-bullet-list').click();
    await page.keyboard.type('Formatted via right sidebar');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.getByTestId('fmt-callout-note').click();
    await expect(editor.locator('ul li')).toContainText(['Formatted via right sidebar']);
    await expect(editor.locator('[data-callout="note"]').first()).toBeVisible();

    // Save named version, then click Done to return to read-only viewer with persisted changes.
    await page.getByTestId('save-named-version').click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 15_000 });
    await clickMoreItem(page, 'exit-edit-mode');
    await expect(page.getByTestId('markdown-readonly-viewer')).toBeVisible();
    await expect(page.getByTestId('markdown-formatting-sidebar')).toHaveCount(0);
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('Formatted via right sidebar');
  });

  test('opens external Markdown links in a new tab (keeping #section links in-page), highlights code blocks, continues checklists on Enter, and renders iMessage-style nested comments', async ({
    page,
    context,
  }) => {
    await signIn(context, 'rich-polish-owner@example.com');
    const md = [
      '# Polish Spec',
      '',
      'See [External Docs](https://example.com) or jump to [Details](#details).',
      '',
      '## Details',
      '',
      '```typescript',
      'export const answer: number = 42;',
      '```',
      '',
    ].join('\n');
    const slug = await newMarkdown(page, 'Polish Spec', md);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);

    // 1. Read-only viewer: external link opens in new tab; #section link stays in same page.
    const viewer = page.getByTestId('markdown-readonly-viewer');
    const extLink = viewer.locator('a', { hasText: 'External Docs' });
    await expect(extLink).toHaveAttribute('target', '_blank');
    await expect(extLink).toHaveAttribute('rel', /noopener/);
    const secLink = viewer.locator('a', { hasText: 'Details' });
    await expect(secLink).not.toHaveAttribute('target', '_blank');

    // 2. Read-only viewer: code block gets highlight.js syntax highlighting tokens.
    await expect(viewer.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 10_000 });

    // 3. Edit mode: code block also gets live syntax highlighting, and Enter continues checklists.
    await clickMoreItem(page, 'enter-edit-mode');
    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 10_000 });

    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.getByTestId('fmt-task-list').click();
    await page.keyboard.type('First task');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second task');
    await expect(editor).toContainText('- [ ] First task');
    await expect(editor).toContainText('- [ ] Second task');

    // Save v2 and return to read-only viewer: checklists render as real <input type="checkbox"> items.
    await page.getByTestId('save-named-version').click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 15_000 });
    await clickMoreItem(page, 'exit-edit-mode');
    await expect(viewer.locator('input[type="checkbox"]')).toHaveCount(2);
    await expect(viewer).toContainText('First task');
    await expect(viewer).toContainText('Second task');

    // 4. iMessage-style comment bubbles & nested replies.
    await page.getByRole('button', { name: /Comments/ }).click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('Top-level message');
    await page.getByRole('button', { name: 'Post comment' }).click();
    const rootBubble = page.getByTestId('comment-bubble').first();
    await expect(rootBubble).toBeVisible();
    await expect(rootBubble).toHaveAttribute('data-own', 'true');
    await expect(rootBubble).toContainText('Top-level message');

    await page.getByRole('button', { name: 'Reply' }).first().click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('Nested reply message');
    await page.getByRole('button', { name: 'Post comment' }).click();
    const replyList = page.getByTestId('comment-replies').first();
    await expect(replyList).toBeVisible();
    const firstReply = replyList.getByTestId('comment-reply-bubble').first();
    await expect(firstReply).toContainText('Nested reply message');
    const firstReplyId = await firstReply.getAttribute('data-comment-id');
    expect(firstReplyId).toBeTruthy();

    // Reply directly to the nested reply (depth 2).
    await page.getByTestId(`reply-to-${firstReplyId}`).click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('Reply to nested reply');
    await page.getByRole('button', { name: 'Post comment' }).click();
    const deepReply = page.locator('[data-testid="comment-reply-bubble"][data-depth="2"]').first();
    await expect(deepReply).toBeVisible();
    await expect(deepReply).toContainText('Reply to nested reply');

    // Verify parent_id persisted on the server as the first reply's id.
    const listed = await context.request.get(`/api/v1/artifacts/${slug}/comments`);
    const commentsBody = (await listed.json()) as { comments: { id: string; parent_id: string | null; body: string }[] };
    const savedDeep = commentsBody.comments.find((c) => c.body === 'Reply to nested reply');
    expect(savedDeep?.parent_id).toBe(firstReplyId);

    // Edit the nested reply inline and verify persistence.
    const deepReplyId = await deepReply.getAttribute('data-comment-id');
    expect(deepReplyId).toBeTruthy();
    await page.getByTestId(`edit-comment-${deepReplyId}`).click();
    await page.getByTestId('edit-comment-input').fill('Edited nested reply');
    await page.getByTestId('edit-comment-save').click();
    await expect(page.locator(`[data-comment-id="${deepReplyId}"]`)).toContainText('Edited nested reply');

    // Delete the depth-2 reply using the custom confirmation dialog (no native browser popup).
    let nativeDialog = false;
    page.on('dialog', () => {
      nativeDialog = true;
    });
    await page.getByTestId(`delete-comment-${deepReplyId}`).click();
    await expect(page.getByTestId('delete-comment-dialog')).toBeVisible();
    await page.getByTestId('delete-comment-cancel').click();
    await expect(deepReply).toBeVisible();

    await page.getByTestId(`delete-comment-${deepReplyId}`).click();
    await page.getByTestId('delete-comment-confirm').click();
    await expect(page.locator(`[data-comment-id="${deepReplyId}"]`)).toHaveCount(0);

    // Deleting the root comment cascades and removes its nested reply too.
    const rootId = await rootBubble.getAttribute('data-comment-id');
    expect(rootId).toBeTruthy();
    await page.getByTestId(`delete-comment-${rootId}`).click();
    await expect(page.getByTestId('delete-comment-dialog')).toContainText('1 nested reply');
    await page.getByTestId('delete-comment-confirm').click();
    await expect(page.getByText('No comments yet.')).toBeVisible();
    expect(nativeDialog).toBe(false);
  });
});

test.describe('M27 templates & backlinks', () => {
  test('marks a template, discovers it in the gallery, and instantiates it from the New artifact modal', async ({ page, context }) => {
    await signIn(context, 'tpl-ui-owner@example.com');
    const slug = await newMarkdown(page, 'Runbook template', '# Runbook\n\n## Steps\n');

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await page.getByTestId('share-advanced').locator('summary').click();
    await page.getByTestId('template-toggle').check();
    await page.getByTestId('template-category').fill('Runbooks');
    await page.getByTestId('template-category').blur();
    await expect(page.getByTestId('template-toggle')).toBeChecked();
    await page.getByTestId('view-artifact-button').click();

    const sharing = await context.request.get(`/api/v1/artifacts/${slug}/sharing`);
    expect(((await sharing.json()) as { is_template: boolean }).is_template).toBe(true);

    // Gallery → Templates tab lists it.
    await page.goto('/?scope=templates');
    await expect(page.getByRole('heading', { name: 'Templates' })).toBeVisible();
    await expect(page.getByText('Runbook template').first()).toBeVisible();

    // New artifact modal offers it as a starting point and instantiates a copy.
    await page.getByRole('button', { name: 'New artifact' }).click();
    await expect(page.getByTestId('template-starters')).toBeVisible();
    await page.getByTestId(`template-starter-${slug}`).click();
    await expect(page).toHaveURL(/\/a\//);
    const createdSlug = new URL(page.url()).pathname.split('/')[2] ?? '';
    expect(createdSlug).not.toBe(slug);
    const created = await context.request.get(`/api/v1/artifacts/${createdSlug}`);
    const body = (await created.json()) as { forked_from: string; version: { content: string } };
    expect(body.forked_from).toBeTruthy();
    expect(body.version.content).toContain('Runbook');
  });

  test('backlinks appear for readers of the source and stay hidden otherwise', async ({ page, context, browser }) => {
    await signIn(context, 'bl-ui-owner@example.com');
    const target = await context.request.post('/api/v1/artifacts', {
      data: { title: 'Linked target', type: 'text/markdown', content: '# Linked target\n' },
      headers: { origin: APP_ORIGIN },
    });
    const targetSlug = ((await target.json()) as { slug: string }).slug;

    const source = await context.request.post('/api/v1/artifacts', {
      data: {
        title: 'Private source',
        type: 'text/markdown',
        content: `# Private source\n\nSee curio://${targetSlug}.\n`,
      },
      headers: { origin: APP_ORIGIN },
    });
    const sourceSlug = ((await source.json()) as { slug: string }).slug;

    // The owner can read both, so the backlink is visible in the Inspect drawer.
    await page.goto(`/a/${targetSlug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: /Inspect artifact/ }).click();
    await expect(page.getByTestId('inspect-backlinks')).toContainText(`curio://${sourceSlug}`);

    // A viewer granted only the target does not see the private source at all.
    const shared = await context.request.post(`/api/v1/artifacts/${targetSlug}/share`, {
      data: { emails: ['bl-ui-viewer@example.com'], role: 'viewer' },
      headers: { origin: APP_ORIGIN },
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();
    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await signIn(viewerContext, 'bl-ui-viewer@example.com');
    await viewerPage.goto(`/a/${targetSlug}`);
    await viewerPage.getByRole('button', { name: 'More artifact actions' }).click();
    await viewerPage.getByRole('menuitem', { name: /Inspect artifact/ }).click();
    await expect(viewerPage.getByTestId('inspect-drawer')).toBeVisible();
    await expect(viewerPage.getByText('No artifacts link here yet.')).toBeVisible();
    expect(await viewerPage.content()).not.toContain(sourceSlug);
    await viewerContext.close();
  });
});

const MCP_URL = `http://127.0.0.1:${Number(new URL(APP_ORIGIN).port) + 2}/mcp`;

test.describe('M28 living dashboards', () => {
  test('configures a read-only refresh, refreshes on demand, and rejects a mutating tool', async ({ page, context }) => {
    await signIn(context, 'operator@example.com');
    const connector = await context.request.post('/api/v1/admin/connectors', {
      headers: { origin: APP_ORIGIN },
      data: {
        name: 'living',
        url: MCP_URL,
        auth_kind: 'none',
        allowed_tools: ['echo', 'delete_everything'],
      },
    });
    expect(connector.ok(), await connector.text()).toBeTruthy();

    const created = await context.request.post('/api/v1/artifacts', {
      data: {
        title: 'Live ops dashboard',
        type: 'text/html',
        files: {
          'index.html':
            '<!doctype html><html><body><div id="root">dashboard</div></body></html>',
          'data.json': '{"echoed":null}',
        },
        capabilities: ['connectors', 'storage'],
        connector_tools: ['living/echo'],
        storage_mode: 'shared',
      },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const slug = ((await created.json()) as { slug: string }).slug;

    await page.goto(`/a/${slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByRole('menuitem', { name: /Inspect artifact/ }).click();
    await expect(page.getByTestId('refresh-config')).toBeVisible();

    // A mutating tool is refused with an actionable error.
    await page.getByTestId('refresh-tool').fill('living/delete_everything');
    await page.getByTestId('refresh-save').click();
    await expect(page.getByTestId('refresh-config')).toContainText(/read-only/i);

    // The read-only tool saves, and the status pill + Refresh now button appear.
    await page.getByTestId('refresh-tool').fill('living/echo');
    await page.getByTestId('refresh-save').click();
    await expect(page.getByTestId('refresh-config')).toContainText('Refresh schedule saved.');
    await page.keyboard.press('Escape');

    // The page refetches the schedule when the drawer closes and shows the freshness bar with its Refresh now button.
    await expect(page.getByTestId('refresh-freshness')).toBeVisible();
    await expect(page.getByTestId('refresh-pill')).toHaveText('NOT REFRESHED YET');
    await page.getByTestId('refresh-now').click();
    await expect(page.getByTestId('refresh-pill')).toContainText(/REFRESHED/);

    // The refresh committed v2 with the connector payload in data.json.
    const latest = await context.request.get(`/api/v1/artifacts/${slug}`);
    const body = (await latest.json()) as { current_version: number; version: { files: Record<string, string> } };
    expect(body.current_version).toBe(2);
    expect(body.version.files['data.json']).toContain('echo');
  });
});

test.describe('M29 responsive OpenCode audit', () => {
  const VIEWPORTS = [
    { name: 'desktop 1440x900', viewport: { width: 1440, height: 900 } },
    { name: 'mobile 390x844', viewport: MEDIA_MOBILE },
  ];

  for (const device of VIEWPORTS) {
    test(`Phase 4 surfaces stay inside the viewport with 44px targets (${device.name})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: device.viewport });
      const page = await context.newPage();
      await signIn(context, `m29-${device.name.split(' ')[0]}@example.com`);
      const slug = await newMarkdown(page, 'Responsive phase 4', LONG_DOC);

      // M24: stage a proposal through the API, then review it in the drawer.
      const staged = await context.request.post(`/api/v1/artifacts/${slug}/proposals`, {
        data: { title: 'Responsive tweak', content: '# Responsive phase 4\n\nProposed body.\n' },
        headers: { origin: APP_ORIGIN },
      });
      expect(staged.ok(), await staged.text()).toBeTruthy();

      const assertNoOverflow = async (label: string): Promise<void> => {
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(overflow.scrollWidth, `${label} must not overflow horizontally`).toBeLessThanOrEqual(
          overflow.clientWidth + 1,
        );
      };

      // Phones get the 44x44 floor (WCAG 2.5.5); pointer viewports need 24x24 (2.5.8).
      const minTarget = device.viewport.width < 640 ? 44 : 24;
      const assertTouchTargets = async (label: string): Promise<void> => {
        const small = await page.evaluate((floor) =>
          Array.from(document.querySelectorAll<HTMLElement>('[data-touch-target]'))
            .filter((element) => element.offsetParent !== null)
            .map((element) => {
              const rect = element.getBoundingClientRect();
              return { label: element.getAttribute('data-testid') ?? element.tagName, width: rect.width, height: rect.height };
            })
            .filter((entry) => entry.width < floor - 0.5 || entry.height < floor - 0.5),
        minTarget);
        expect(small, `${label} touch targets must be at least ${minTarget}x${minTarget}`).toEqual([]);
      };

      await page.goto(`/a/${slug}`);
      await assertNoOverflow('artifact page');

      // M24: proposals drawer + accept & merge.
      await page.getByTestId('proposals-button').click();
      await expect(page.getByTestId('proposals-drawer')).toBeVisible();
      await expect(page.getByTestId('proposal-diff')).toContainText('Proposed body.');
      await assertNoOverflow('proposals drawer');
      await assertTouchTargets('proposals drawer');
      await page.getByTestId('proposal-accept').click();
      await expect
        .poll(async () => {
          const response = await context.request.get(`/api/v1/artifacts/${slug}`);
          return ((await response.json()) as { current_version: number }).current_version;
        })
        .toBe(2);
      await page.keyboard.press('Escape');

      // M25: activity drawer + filter chips.
      await page.getByTestId('artifact-more-menu').click();
      await page.getByTestId('activity-button').click();
      await expect(page.getByTestId('activity-timeline')).toContainText(/Merged a proposal/);
      await assertNoOverflow('activity drawer');
      await assertTouchTargets('activity drawer');
      await page.getByTestId('activity-filter-proposal').click();
      await expect(page.getByTestId('activity-timeline')).toContainText(/Merged a proposal/);
      await page.keyboard.press('Escape');

      // M26: the outline is reachable at every width.
      if (device.viewport.width >= 1280) {
        await expect(page.getByTestId('document-outline')).toBeVisible();
        await assertTouchTargets('desktop outline');
      } else {
        await page.getByTestId('outline-open').click();
        await expect(page.getByTestId('outline-panel')).toBeVisible();
        await assertNoOverflow('outline panel');
        await page.getByTestId('outline-close').click();
      }

      // M23: share dialog keeps the access-duration control and the expiry badge.
      await page.getByRole('button', { name: 'Share', exact: true }).click();
      await expect(page.getByTestId('share-duration')).toBeVisible();
      await assertNoOverflow('share dialog');
      await page.getByLabel('Invite by email').fill(`m29-viewer-${device.viewport.width}@example.com`);
      await page.getByTestId('share-duration').click();
      await page.getByRole('menuitem', { name: '24 hours' }).click();
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await expect(page.getByTestId('grant-expiry-badge').first()).toContainText(/EXPIRES IN/);
      await assertTouchTargets('share dialog');
      await page.getByTestId('view-artifact-button').click();

      await context.close();
    });
  }

  test('mobile gallery reaches templates and the artifact toolbar stays usable', async ({ browser }) => {
    const context = await browser.newContext({ viewport: MEDIA_MOBILE });
    const page = await context.newPage();
    await signIn(context, 'm29-templates@example.com');
    const slug = await newMarkdown(page, 'Mobile template', '# Mobile template\n\n## Steps\n');
    const marked = await context.request.post(`/api/v1/artifacts/${slug}/template`, {
      data: { is_template: true, category: 'Runbooks' },
      headers: { origin: APP_ORIGIN },
    });
    expect(marked.ok(), await marked.text()).toBeTruthy();

    await page.goto('/?scope=templates');
    await expect(page.getByRole('heading', { name: 'Templates' })).toBeVisible();
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

    await page.goto(`/a/${slug}`);
    for (const testId of ['activity-button', 'proposals-button', 'refresh-now']) {
      const control = page.getByTestId(testId);
      if ((await control.count()) === 0) continue;
      await expect(control).toBeVisible();
    }
    await context.close();
  });
});

test.describe('M26 follow presenter on slides & anonymous isolation', () => {
  const DECK = ['# Slide one', 'Body one', '---', '# Slide two', 'Body two', '---', '# Slide three', 'Body three'].join('\n');

  test('following a presenter on a slide deck tracks slide changes', async ({ page, context, browser }) => {
    await signIn(context, 'slides-presenter@example.com');
    const created = await context.request.post('/api/v1/artifacts', {
      data: { title: 'Follow deck', type: 'application/vnd.curio.slides', content: DECK },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const slug = ((await created.json()) as { slug: string }).slug;
    const shared = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['slides-follower@example.com'], role: 'editor' },
      headers: { origin: APP_ORIGIN },
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await expect(page.getByTestId('slide-counter')).toContainText('Slide 1');

    const followerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const followerPage = await followerContext.newPage();
    await signIn(followerContext, 'slides-follower@example.com');
    await followerPage.goto(`/a/${slug}`);
    await clickMoreItem(followerPage, 'enter-edit-mode');
    await expect(followerPage.getByTestId('slide-counter')).toContainText('Slide 1');

    const chip = followerPage.getByTestId('collaborator-chip-slides-presenter@example.com');
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await chip.click();
    await expect(followerPage.getByTestId('follow-banner')).toContainText('FOLLOWING SLIDES-PRESENTER');

    // The presenter advances twice; the follower lands on the same slide.
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(followerPage.getByTestId('slide-counter')).toContainText('Slide 3', { timeout: 15_000 });
    await followerContext.close();
  });

  test('anonymous public viewers see no presence and get rendered callouts and toggles', async ({ context, browser }) => {
    await signIn(context, 'm26-public-owner@example.com');
    const content = [
      '# Public doc',
      '',
      '> [!TIP]',
      '> Read this first.',
      '',
      '<details><summary>More detail</summary>',
      '',
      'Hidden body text.',
      '',
      '</details>',
      '',
    ].join('\n');
    const created = await context.request.post('/api/v1/artifacts', {
      data: { title: 'Public callouts', type: 'text/markdown', content },
      headers: { origin: APP_ORIGIN },
    });
    const slug = ((await created.json()) as { slug: string }).slug;
    const published = await context.request.post(`/api/v1/artifacts/${slug}/public`, {
      data: { public: true },
      headers: { origin: APP_ORIGIN },
    });
    expect(published.ok(), await published.text()).toBeTruthy();

    const anonContext = await browser.newContext();
    const anonPage = await anonContext.newPage();
    await anonPage.goto(`/a/${slug}`);
    await expect(anonPage.locator('h1').first()).toHaveText('Public callouts');

    // ED-2: no presence chips and no follow affordance for anonymous viewers.
    await expect(anonPage.getByTestId('collaborator-chips')).toHaveCount(0);
    await expect(anonPage.getByTestId('follow-banner')).toHaveCount(0);

    // The sanitized viewer renders GFM callouts and <details> toggles.
    await expect(anonPage.locator('blockquote[data-callout="tip"]')).toBeVisible();
    await expect(anonPage.locator('blockquote[data-callout="tip"]')).toContainText('Read this first.');
    await expect(anonPage.getByTestId('markdown-details')).toBeVisible();
    await anonPage.getByText('More detail').click();
    await expect(anonPage.getByText('Hidden body text.')).toBeVisible();
    await anonContext.close();
  });
});

test.describe('M26 follow presenter on Excalidraw', () => {
  test('the whiteboard publishes presence and enters follow mode from a chip', async ({ page, context, browser }) => {
    test.setTimeout(150_000);
    await signIn(context, 'board-presenter@example.com');
    const created = await context.request.post('/api/v1/artifacts', {
      data: {
        title: 'Follow board',
        type: 'application/vnd.excalidraw+json',
        content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }),
      },
      headers: { origin: APP_ORIGIN },
    });
    const slug = ((await created.json()) as { slug: string }).slug;
    const shared = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['board-follower@example.com'], role: 'editor' },
      headers: { origin: APP_ORIGIN },
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();

    await page.setViewportSize({ width: 1440, height: 900 });
    const followerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const followerPage = await followerContext.newPage();
    await signIn(followerContext, 'board-follower@example.com');
    await page.goto(`/a/${slug}`);
    await followerPage.goto(`/a/${slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await clickMoreItem(followerPage, 'enter-edit-mode');

    // Excalidraw loads its canvas bundle (and local fonts) on both clients.
    await Promise.all([
      expect(page.getByTestId('excalidraw-host').locator('canvas').first()).toBeVisible({ timeout: 60_000 }),
      expect(followerPage.getByTestId('excalidraw-host').locator('canvas').first()).toBeVisible({ timeout: 60_000 }),
    ]);

    // Presence chips render on the whiteboard header (no caret extension required).
    const chip = followerPage.getByTestId('collaborator-chip-board-presenter@example.com');
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.click();
    await expect(followerPage.getByTestId('follow-banner')).toContainText('FOLLOWING BOARD-PRESENTER');
    // Replay of the presenter's board viewport must not throw (the canvas stays visible).
    await expect(followerPage.getByTestId('excalidraw-host').locator('canvas').first()).toBeVisible();

    await followerPage.keyboard.press('Escape');
    await expect(followerPage.getByTestId('follow-banner')).toHaveCount(0);
    await followerContext.close();
  });
});
