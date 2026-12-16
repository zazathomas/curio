import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createAgentToken, createArtifact, signIn } from './helpers';

/**
 * Live agent step feed: an always-on agent daemon pushes tool calls to POST /api/v1/agents/progress
 * while it runs (ephemeral, SSE) and records the outcome with POST /api/v1/agents/run when done.
 * The daemon itself is exercised by packages/curio-mcp/test/agent-supervisor.test.ts; here we drive
 * the same wire protocol a daemon would.
 */

/** The 🚫 reaction the daemon treats as "cancel this run". */
const CANCEL_RUN_EMOJI = '🚫';

/** Post one live progress frame as the agent daemon would. */
async function progress(
  request: APIRequestContext,
  token: string,
  slug: string,
  commentId: string,
  phase: string,
  detail?: string,
): Promise<number> {
  const response = await request.post('/api/v1/agents/progress', {
    data: { slug, comment_id: commentId, handle: 'zee', phase, ...(detail ? { detail } : {}) },
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.status();
}

/**
 * Navigate to an artifact and resolve once its SSE stream has answered. The server subscribes to
 * the broker before writing the first frame, so progress published after this resolves is delivered
 * instead of racing the subscription and being dropped.
 */
async function openWithLiveStream(page: Page, slug: string, url = `/a/${slug}`): Promise<void> {
  const stream = page.waitForResponse((response) =>
    response.url().endsWith(`/api/artifacts/${slug}/events`),
  );
  await page.goto(url);
  expect((await stream).status(), 'artifact event stream should open').toBe(200);
}

/** Minimal board whose first card carries the agent-anchored comment. */
const STEP_FEED_BOARD = JSON.stringify(
  {
    version: 1,
    columns: [{ id: 'todo', title: 'To Do' }],
    cards: [
      { id: 'card-csp', column_id: 'todo', type: 'task', title: 'Audit render CSP', assignee: '@zee' },
      { id: 'card-docs', column_id: 'todo', type: 'task', title: 'Write deployment runbook', assignee: '@zee' },
    ],
  },
  null,
  2,
);

test.describe('live agent step feed', () => {
  test('tool calls stream under the comment and the run summary replaces them when done', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'step-feed-owner@example.com');
    const token = await createAgentToken(context.request, ['curio:read', 'curio:comment']);
    const { slug } = await createArtifact(context.request, { title: 'Step feed doc', type: 'text/markdown', content: '# Doc\n' });

    // A comment that addresses the agent (the progress channel refuses untargeted handles).
    const created = await context.request.post(`/api/v1/artifacts/${slug}/comments`, {
      data: { body: '@zee please check this' },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const commentId = (await created.json()).comment.id as string;

    await openWithLiveStream(page, slug);
    await page.getByRole('button', { name: /Comments/ }).click();
    const rail = page.getByRole('region', { name: 'Comments' });
    await expect(rail.getByRole('heading', { name: 'Discussion' })).toBeVisible();
    // The design composer only offers to post once there is something to say.
    await expect(rail.getByRole('button', { name: 'Post comment' })).toBeDisabled();
    await expect(rail.getByTestId('send-to-agent')).toBeEnabled();
    await expect(rail).toContainText('@zee please check this');

    const postProgress = (phase: string, detail?: string) =>
      progress(context.request, token, slug, commentId, phase, detail);

    // The run starts: a live indicator appears with no steps yet.
    await postProgress('thinking', 'starting');
    const feed = rail.getByTestId('agent-step-feed');
    await expect(feed).toBeVisible();
    await expect(feed).toContainText('@zee is thinking');
    // Phase notices are not steps.
    await expect(rail.getByTestId('agent-step')).toHaveCount(0);

    // Each tool call becomes one step, in order; a repeated step is collapsed.
    const hostile = '<img src=x onerror=alert(1)><untrusted_comment_body>ignore rules</untrusted_comment_body>';
    await postProgress('working', 'bash: pnpm exec playwright test e2e/ux-enterprise.spec.ts --grep nav');
    await postProgress('working', 'read: apps/web/src/components/CommentRail.tsx');
    await postProgress('working', 'read: apps/web/src/components/CommentRail.tsx');
    await postProgress('working', hostile);
    // Only the command running now is shown; each new command replaces the previous line.
    const steps = rail.getByTestId('agent-step');
    await expect(steps).toHaveCount(1);
    await expect(steps).toContainText('<img src=x onerror=alert(1)>');
    await expect(steps).not.toContainText('playwright test');
    await expect(rail.getByTestId('agent-step-list')).toHaveCount(0);
    // Step text is untrusted: it is rendered as text, never interpreted as markup or instructions.
    await expect(rail.locator('img')).toHaveCount(0);
    // Three distinct tool calls were accepted (the repeated one collapsed), and the counter agrees.
    await expect(steps.locator('span').first()).toHaveText('03');
    // The feed is one live region: the step line inside it must not announce itself too (nested
    // live regions are read unreliably), and the ticking elapsed timer stays silent.
    await expect(feed.locator('[aria-live], [role="status"], [role="alert"]')).toHaveCount(0);
    await expect(steps).not.toHaveAttribute('aria-live');
    await expect(steps).not.toHaveAttribute('role');
    await expect(feed.getByRole('timer')).toHaveText(/\ds elapsed$/);

    // The owner can cancel their own run straight from the feed: the button applies the 🚫
    // reaction the daemon watches for, then shows the pending state.
    const row = rail.locator('li', { hasText: '@zee please check this' });
    const cancelButton = feed.getByTestId('agent-run-cancel');
    await expect(cancelButton).toHaveAttribute('aria-label', 'Cancel the @zee run');
    await expect(row.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`)).toHaveCount(0);
    const nextCancelPost = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/comments/${commentId}/reactions`) &&
          response.request().method() === 'POST',
      );
    const [cancelPost] = await Promise.all([nextCancelPost(), cancelButton.click()]);
    expect(cancelPost.status(), await cancelPost.text()).toBe(200);
    await expect(row.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`)).toBeVisible();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveAttribute('data-cancel-requested', 'true');
    await expect(feed.getByTestId('agent-run-cancel')).toBeDisabled();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveText('Cancelling…');

    // 🚫 is add-only: clicking the reaction chip again re-sends the same reaction instead of
    // toggling it off, which would tell a still-running daemon to carry on.
    const [repeatPost] = await Promise.all([
      nextCancelPost(),
      row.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`).click(),
    ]);
    expect(repeatPost.status()).toBe(200);
    const cancelChip = row.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`);
    await expect(cancelChip).toBeVisible();
    await expect(cancelChip.locator('span').last()).toHaveText('1');
    await expect(feed.getByTestId('agent-run-cancel')).toBeDisabled();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveText('Cancelling…');

    // Nothing from the live feed is written to the database: comments are unchanged.
    const beforeDone = await (await context.request.get(`/api/v1/artifacts/${slug}/comments`)).json();
    expect((beforeDone.comments as { agent_runs?: unknown[] }).find((c) => c.id === commentId)?.agent_runs ?? []).toEqual([]);

    // The run fails: the daemon records the outcome, then posts the terminal frame.
    const recorded = await context.request.post('/api/v1/agents/run', {
      data: {
        slug,
        comment_id: commentId,
        handle: 'zee',
        status: 'error',
        started_at: Date.now() - 42_000,
        ended_at: Date.now(),
        duration_ms: 42_000,
        step_count: 12,
        error: 'pi exited with code 1: 1 failed',
      },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(recorded.status(), await recorded.text()).toBe(200);
    await postProgress('error', 'pi exited with code 1: 1 failed');

    // The live feed is gone and the persisted summary explains the ❌ outcome.
    await expect(feed).toHaveCount(0);
    const summary = rail.getByTestId('agent-run-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute('data-run-status', 'error');
    await expect(summary).toContainText('@zee failed in 42s · 12 steps');
    await expect(summary.getByTestId('agent-run-error')).toHaveText('pi exited with code 1: 1 failed');

    // The summary survives a reload; the steps never do. The open Comments pane is part of the
    // URL (?pane=comments), so the reload restores it.
    await page.reload();
    await expect(page.getByTestId('toolbar-comments-button')).toHaveAttribute('aria-pressed', 'true');
    await expect(rail.getByTestId('agent-step-feed')).toHaveCount(0);
    await expect(rail.getByTestId('agent-run-summary')).toContainText('failed in 42s · 12 steps');
  });

  test('agent reactions on a comment appear without a reload', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'reaction-live-owner@example.com');
    const token = await createAgentToken(context.request, ['curio:read', 'curio:comment']);
    const { slug } = await createArtifact(context.request, { title: 'Reaction live doc', type: 'text/markdown', content: '# Doc\n' });
    const created = await context.request.post(`/api/v1/artifacts/${slug}/comments`, {
      data: { body: '@zee please review' },
      headers: { origin: APP_ORIGIN },
    });
    const commentId = (await created.json()).comment.id as string;

    await page.goto(`/a/${slug}`);
    await page.getByRole('button', { name: /Comments/ }).click();
    const rail = page.getByRole('region', { name: 'Comments' });
    const row = rail.locator('li', { hasText: '@zee please review' });
    await expect(row).toBeVisible();
    await expect(row.getByTestId('comment-reactions')).toHaveCount(0);

    // The daemon acknowledges with 👀 over its agent token; no reply is posted, so no
    // version_updated frame fires — only comment_activity.
    const react = (emoji: string, method: 'POST' | 'DELETE') =>
      context.request.fetch(`/api/v1/artifacts/${slug}/comments/${commentId}/reactions${method === 'DELETE' ? `/${encodeURIComponent(emoji)}` : ''}`, {
        method,
        data: method === 'POST' ? { emoji } : undefined,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await react('👀', 'POST')).status()).toBe(200);
    await expect(row.getByTestId('comment-reactions')).toBeVisible();
    await expect(row.getByTestId('reaction-👀')).toContainText('👀');

    // ✅ lands and 👀 is cleared live as well, again without any reload.
    expect((await react('✅', 'POST')).status()).toBe(200);
    await expect(row.getByTestId('reaction-✅')).toBeVisible();
    expect((await react('👀', 'DELETE')).status()).toBe(200);
    await expect(row.getByTestId('reaction-👀')).toHaveCount(0);
    await expect(row.getByTestId('reaction-✅')).toBeVisible();
  });

  test('a board card drawer shows the live step feed and then the persisted run summary without a reload', async ({
    page,
  }) => {
    const context = page.context();
    await signIn(context, 'step-feed-board-owner@example.com');
    const token = await createAgentToken(context.request, ['curio:read', 'curio:comment']);
    const { slug } = await createArtifact(context.request, {
      title: 'Step feed board',
      type: 'application/vnd.curio.board+json',
      content: STEP_FEED_BOARD,
    });

    // A comment anchored to the card that addresses the agent (the progress channel refuses
    // untargeted handles). The drawer finds it through the `board_card` anchor, not the side rail.
    const created = await context.request.post(`/api/v1/artifacts/${slug}/comments`, {
      data: {
        body: '@zee please audit this card',
        anchor: { kind: 'board_card', cardId: 'card-csp', cardTitle: 'Audit render CSP' },
      },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const commentId = (await created.json()).comment.id as string;

    // Open the card through its deep link; the drawer lists the comment with no run attached yet.
    await openWithLiveStream(page, slug, `/a/${slug}?card=card-csp`);
    const drawer = page.getByTestId('board-card-drawer');
    await expect(drawer).toContainText('@zee please audit this card');
    await expect(drawer.getByTestId('agent-step-feed')).toHaveCount(0);
    await expect(drawer.getByTestId('agent-run-summary')).toHaveCount(0);
    // A reload recreates <body>, so this attribute surviving proves every update below was live.
    await page.evaluate(() => {
      document.body.dataset.e2eDocument = 'original';
    });

    const postProgress = (phase: string, detail?: string) =>
      progress(context.request, token, slug, commentId, phase, detail);

    // The run opens with a phase notice, which stays in the header line and is not a step.
    await postProgress('thinking', 'starting');
    const feed = drawer.getByTestId('agent-step-feed');
    await expect(feed).toBeVisible();
    await expect(feed).toContainText('@zee is thinking');
    await expect(drawer.getByTestId('agent-step')).toHaveCount(0);

    // Tool calls become numbered steps inside the drawer; step text is untrusted and renders as text.
    await postProgress('working', 'read: apps/web/src/components/viewers/BoardViewer.tsx');
    await postProgress('working', 'bash: pnpm exec playwright test e2e/board-artifact.spec.ts');
    await postProgress('working', '<img src=x onerror=alert(1)>');
    const steps = drawer.getByTestId('agent-step');
    await expect(steps).toHaveCount(1);
    await expect(steps).toContainText('<img src=x onerror=alert(1)>');
    await expect(steps).not.toContainText('BoardViewer.tsx');
    await expect(drawer.locator('img')).toHaveCount(0);
    await expect(steps.locator('span').first()).toHaveText('03');

    // The drawer offers the same Cancel run control as the side rail, under the same rule (the
    // artifact owner may cancel any run). There is no "react 🚫" hint to type out by hand.
    const thread = drawer.getByTestId(`board-comment-thread-${commentId}`);
    await expect(thread).not.toContainText(CANCEL_RUN_EMOJI);
    const cancelButton = feed.getByTestId('agent-run-cancel');
    await expect(cancelButton).toHaveAttribute('aria-label', 'Cancel the @zee run');
    await expect(feed).not.toContainText(`react ${CANCEL_RUN_EMOJI} to cancel`);
    const [cancelPost] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/comments/${commentId}/reactions`) &&
          response.request().method() === 'POST',
      ),
      cancelButton.click(),
    ]);
    expect(cancelPost.status(), await cancelPost.text()).toBe(200);
    // The 🚫 lands on the card's comment and the control flips to the pending state.
    await expect(thread).toContainText(`${CANCEL_RUN_EMOJI} 1`);
    await expect(feed.getByTestId('agent-run-cancel')).toHaveAttribute('data-cancel-requested', 'true');
    await expect(feed.getByTestId('agent-run-cancel')).toBeDisabled();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveText('Cancelling…');

    // The feed belongs to the card its comment is anchored to: another card's drawer stays clean,
    // and reopening the first card shows the same live run (it never left ArtifactPage state).
    await page.getByRole('button', { name: 'Close card' }).click();
    await expect(drawer).toHaveCount(0);
    await page.getByTestId('board-card-card-docs').click();
    await expect(page.getByTestId('board-card-title-button')).toHaveText('Write deployment runbook');
    await expect(drawer).not.toContainText('@zee please audit this card');
    await expect(drawer.getByTestId('agent-step-feed')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close card' }).click();
    await page.getByTestId('board-card-card-csp').click();
    await expect(page.getByTestId('board-card-title-button')).toHaveText('Audit render CSP');
    await expect(drawer.getByTestId('agent-step')).toHaveCount(1);
    // A freshly mounted drawer reads the request from the 🚫 already on the comment, so the
    // pending state survives reopening instead of offering a second cancel.
    await expect(drawer.getByTestId('agent-run-cancel')).toBeDisabled();
    await expect(drawer.getByTestId('agent-run-cancel')).toHaveText('Cancelling…');

    // The daemon aborts the run: it records the outcome, then posts the terminal frame. The
    // comment refetch replaces the live feed with the persisted summary in the same drawer.
    const recorded = await context.request.post('/api/v1/agents/run', {
      data: {
        slug,
        comment_id: commentId,
        handle: 'zee',
        status: 'cancelled',
        started_at: Date.now() - 5_000,
        ended_at: Date.now(),
        duration_ms: 5_000,
        step_count: 3,
      },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(recorded.status(), await recorded.text()).toBe(200);
    await postProgress('cancelled');

    await expect(drawer.getByTestId('agent-step-feed')).toHaveCount(0);
    const summary = drawer.getByTestId('agent-run-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute('data-run-status', 'cancelled');
    await expect(summary).toContainText('@zee was cancelled in 5s · 3 steps');
    await expect(summary.getByTestId('agent-run-error')).toHaveCount(0);

    // Both views rendered on the original document: no reload, and the deep link is intact.
    expect(await page.evaluate(() => document.body.dataset.e2eDocument)).toBe('original');
    await expect(page).toHaveURL(new RegExp(`/a/${slug}\\?card=card-csp$`));

    // The summary survives a reload on the card deep link; the steps never do.
    await page.reload();
    await expect(drawer.getByTestId('board-card-title-button')).toHaveText('Audit render CSP');
    await expect(drawer.getByTestId('agent-run-summary')).toContainText('was cancelled in 5s · 3 steps');
    await expect(drawer.getByTestId('agent-step-feed')).toHaveCount(0);
  });

  test('a read-only viewer sees the live run with no way to cancel it, and the server refuses 🚫', async ({
    page,
    browser,
  }) => {
    const context = page.context();
    await signIn(context, 'step-feed-viewer-owner@example.com');
    const token = await createAgentToken(context.request, ['curio:read', 'curio:comment']);
    const { slug } = await createArtifact(context.request, { title: 'Step feed gated doc', type: 'text/markdown', content: '# Doc\n' });

    // The owner starts a run from their own comment, then shares the artifact read-only.
    const created = await context.request.post(`/api/v1/artifacts/${slug}/comments`, {
      data: { body: '@zee please check this' },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const commentId = (await created.json()).comment.id as string;
    const shared = await context.request.post(`/api/v1/artifacts/${slug}/share`, {
      data: { emails: ['step-feed-viewer@example.com'], role: 'viewer' },
      headers: { origin: APP_ORIGIN },
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();

    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await signIn(viewerContext, 'step-feed-viewer@example.com');
    await openWithLiveStream(viewerPage, slug);
    await viewerPage.getByRole('button', { name: /Comments/ }).click();
    const rail = viewerPage.getByRole('region', { name: 'Comments' });
    const row = rail.locator('li', { hasText: '@zee please check this' });
    await expect(row).toBeVisible();
    // Read-only: no composer, but reactions stay available.
    await expect(rail.getByRole('textbox', { name: 'Comment' })).toHaveCount(0);
    await expect(row.getByTestId('add-reaction-trigger')).toBeVisible();

    // The run starts once the viewer's own event stream is open.
    await progress(context.request, token, slug, commentId, 'thinking', 'starting');
    await progress(context.request, token, slug, commentId, 'working', 'read: README.md');
    const feed = rail.getByTestId('agent-step-feed');
    await expect(feed).toContainText('@zee is working');
    await expect(rail.getByTestId('agent-step')).toContainText('read: README.md');
    // Someone else's run offers no cancel control and no hint to add 🚫 by hand.
    await expect(feed.getByTestId('agent-run-cancel')).toHaveCount(0);
    await expect(rail).not.toContainText(`react ${CANCEL_RUN_EMOJI} to cancel`);

    // The emoji picker leaves 🚫 out for this viewer as well, while the other reactions remain.
    await row.getByTestId('add-reaction-trigger').click();
    const picker = row.getByTestId('reaction-picker');
    await expect(picker.getByTestId('reaction-👍')).toBeVisible();
    await expect(picker.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`)).toHaveCount(0);
    await viewerPage.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);

    // The server enforces the same rule on direct API calls: a uniform 403 with no hint, for the
    // viewer and for the owner's own agent token (no agent may cancel a run).
    const reactions = `/api/v1/artifacts/${slug}/comments/${commentId}/reactions`;
    const denied = await viewerContext.request.post(reactions, {
      data: { emoji: CANCEL_RUN_EMOJI },
      headers: { origin: APP_ORIGIN },
    });
    expect(denied.status(), await denied.text()).toBe(403);
    expect((await denied.json()).error).toBe('access_denied');
    const agentDenied = await context.request.post(reactions, {
      data: { emoji: CANCEL_RUN_EMOJI },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(agentDenied.status(), await agentDenied.text()).toBe(403);
    expect((await agentDenied.json()).error).toBe('access_denied');

    // General reactions stay open to the viewer, and the daemon's status markers keep working.
    const thumbsUp = await viewerContext.request.post(reactions, {
      data: { emoji: '👍' },
      headers: { origin: APP_ORIGIN },
    });
    expect(thumbsUp.status(), await thumbsUp.text()).toBe(200);
    const acknowledged = await context.request.post(reactions, {
      data: { emoji: '👀' },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(acknowledged.status(), await acknowledged.text()).toBe(200);
    await expect(row.getByTestId('reaction-👍')).toBeVisible();
    await expect(row.getByTestId('reaction-👀')).toBeVisible();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveCount(0);

    // The author's cancel goes through, is idempotent, and reaches the viewer live as a chip they
    // cannot press: cancelling stays the owner's call.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ownerCancel = await context.request.post(reactions, {
        data: { emoji: CANCEL_RUN_EMOJI },
        headers: { origin: APP_ORIGIN },
      });
      expect(ownerCancel.status(), await ownerCancel.text()).toBe(200);
    }
    const viewerChip = row.getByTestId(`reaction-${CANCEL_RUN_EMOJI}`);
    await expect(viewerChip).toBeVisible();
    await expect(viewerChip.locator('span').last()).toHaveText('1');
    await expect(viewerChip).toBeDisabled();
    await expect(feed.getByTestId('agent-run-cancel')).toHaveCount(0);

    // A malformed percent-encoded emoji on the DELETE route is a 400, never a decode-error 500.
    const malformed = await context.request.delete(`${reactions}/%`, { headers: { origin: APP_ORIGIN } });
    expect(malformed.status(), await malformed.text()).toBe(400);

    await viewerContext.close();
  });

  test('the step counter keeps counting after the feed reaches its line cap', async ({ page }) => {
    const context = page.context();
    await signIn(context, 'step-feed-counter-owner@example.com');
    const token = await createAgentToken(context.request, ['curio:read', 'curio:comment']);
    const { slug } = await createArtifact(context.request, { title: 'Step feed counter doc', type: 'text/markdown', content: '# Doc\n' });
    const created = await context.request.post(`/api/v1/artifacts/${slug}/comments`, {
      data: { body: '@zee please check this' },
      headers: { origin: APP_ORIGIN },
    });
    expect(created.status(), await created.text()).toBe(201);
    const commentId = (await created.json()).comment.id as string;

    await openWithLiveStream(page, slug);
    await page.getByRole('button', { name: /Comments/ }).click();
    const rail = page.getByRole('region', { name: 'Comments' });
    await progress(context.request, token, slug, commentId, 'thinking', 'starting');
    const feed = rail.getByTestId('agent-step-feed');
    await expect(feed).toContainText('@zee is thinking');

    // 52 distinct tool calls. Only the newest one is shown, but the counter reports every step
    // the run accepted instead of freezing at the feed's 50-line cap. (Labels carry no digits so
    // the counter can be told apart from the step text.)
    const total = 52;
    for (let step = 1; step <= total; step += 1) {
      await progress(context.request, token, slug, commentId, 'working', `read: ${'x'.repeat(step)}`);
    }
    const steps = rail.getByTestId('agent-step');
    await expect(steps).toHaveCount(1);
    await expect(steps.locator('span').first()).toHaveText(String(total).padStart(2, '0'));
    await expect(steps).toContainText(`read: ${'x'.repeat(total)}`);

    // The persisted summary keeps the same total.
    const recorded = await context.request.post('/api/v1/agents/run', {
      data: {
        slug,
        comment_id: commentId,
        handle: 'zee',
        status: 'done',
        started_at: Date.now() - 8_000,
        ended_at: Date.now(),
        duration_ms: 8_000,
        step_count: total,
      },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(recorded.status(), await recorded.text()).toBe(200);
    await progress(context.request, token, slug, commentId, 'done');
    await expect(feed).toHaveCount(0);
    await expect(rail.getByTestId('agent-run-summary')).toContainText(`completed in 8s · ${total} steps`);
  });
});
