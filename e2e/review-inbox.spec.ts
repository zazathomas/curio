import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createAgentToken, createArtifact, signIn } from './helpers';

/**
 * Personal review inbox (`/inbox`): mentions, reviewable proposals, and the viewer's live
 * confirmations are listed with the reason and a link to the exact comment thread, proposal
 * diff, or confirmation page. Dismissing a mention is personal and persists. Ordinary edits
 * never appear, and the confirmation decision stays on `/confirm/:id`. The Inbox is the single
 * confirmation queue: the retired `/confirmations` list redirects here and its live count sits
 * on the Inbox navigation link.
 */

const ORIGIN = { origin: APP_ORIGIN };

interface CommentBody {
  comment: { id: string };
}

interface ProposalBody {
  proposal: { id: string };
}

async function share(request: APIRequestContext, slug: string, emails: string[], role: string): Promise<void> {
  const response = await request.post(`/api/v1/artifacts/${slug}/share`, { data: { emails, role }, headers: ORIGIN });
  expect(response.ok(), await response.text()).toBeTruthy();
}

async function addComment(request: APIRequestContext, slug: string, body: string): Promise<{ id: string }> {
  const response = await request.post(`/api/v1/artifacts/${slug}/comments`, { data: { body }, headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as CommentBody).comment;
}

async function resolveComment(request: APIRequestContext, slug: string, id: string): Promise<void> {
  const response = await request.post(`/api/v1/artifacts/${slug}/comments/${id}/resolve`, { headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(200);
}

async function propose(
  request: APIRequestContext,
  slug: string,
  title: string,
  content: string,
  headers: Record<string, string> = ORIGIN,
): Promise<{ id: string }> {
  const response = await request.post(`/api/v1/artifacts/${slug}/proposals`, { data: { title, content }, headers });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as ProposalBody).proposal;
}

/** An agent's policy-gated share queues an HL-2 confirmation for the token's owner. */
async function agentShare(request: APIRequestContext, token: string, slug: string, emails: string[]): Promise<{ id: string }> {
  const response = await request.post(`/api/v1/artifacts/${slug}/share`, {
    data: { emails, role: 'viewer' },
    headers: { ...ORIGIN, authorization: `Bearer ${token}` },
  });
  expect(response.status(), await response.text()).toBe(200);
  const pending = (await response.json() as { pending?: { id: string } }).pending;
  expect(pending?.id, 'agent share should queue a confirmation').toBeTruthy();
  return pending!;
}

function inboxRow(page: Page, kind: 'mention' | 'proposal' | 'confirmation', id?: string) {
  const selector = id
    ? `[data-testid="inbox-item"][data-kind="${kind}"][data-id="${id}"]`
    : `[data-testid="inbox-item"][data-kind="${kind}"]`;
  return page.locator(selector);
}

/** A wire-shaped inbox row for a mocked page (its link is never followed in these tests). */
function mockItem(kind: 'mention' | 'proposal' | 'confirmation', id: string, label: string) {
  const url = kind === 'confirmation' ? `/confirm/${id}` : kind === 'proposal' ? `/a/mock?proposals=1&proposal=${id}` : `/a/mock?comment=${id}`;
  return {
    kind,
    id,
    created_at: Date.now(),
    artifact_slug: 'mock',
    artifact_title: 'Mock artifact',
    label,
    reason: `${label} reason`,
    url,
    actor_email: 'someone@example.com',
    actor_via: 'web',
    expires_at: null,
  };
}

const json = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

test.describe('personal review inbox', () => {
  test('lists proposals and the live confirmation with reasons and exact links; edits and own browser proposals stay out', async ({
    page,
    context,
    browser,
  }) => {
    await signIn(context, 'inbox-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Inbox roadmap',
      type: 'text/markdown',
      content: '# Inbox roadmap\n\nv1 baseline\n',
    });
    await share(context.request, artifact.slug, ['inbox-editor@example.com'], 'editor');
    await share(context.request, artifact.slug, ['inbox-contrib@example.com'], 'contributor');

    // A teammate mentions the owner and stages a proposal in the browser.
    const teammate = await browser.newContext();
    await signIn(teammate, 'inbox-contrib@example.com');
    await addComment(teammate.request, artifact.slug, '@inbox-owner@example.com please review the roadmap');
    const webProposal = await propose(teammate.request, artifact.slug, 'Tidy copy', '# Inbox roadmap\n\nproposed-body-marker\n');
    await teammate.close();

    // The owner's own agent stages a change and queues a policy-gated share.
    const token = await createAgentToken(context.request, ['curio:read', 'curio:write', 'curio:share']);
    const agentProposal = await propose(
      context.request,
      artifact.slug,
      'Agent tidy',
      '# Inbox roadmap\n\nagent-body-marker\n',
      { ...ORIGIN, authorization: `Bearer ${token}` },
    );
    const gate = await createArtifact(context.request, {
      title: 'Gate doc',
      type: 'text/markdown',
      content: '# Gate\n',
    });
    const pending = await agentShare(context.request, token, gate.slug, ['inbox-reader@example.com']);
    // The owner's own browser submission needs no review, and an ordinary edit is not an inbox item.
    await propose(context.request, artifact.slug, 'Owner draft', '# Inbox roadmap\n\nowner-draft-marker\n');
    const edit = await context.request.put(`/api/v1/artifacts/${artifact.slug}`, {
      data: { content: '# Inbox roadmap\n\nv2 published\n', parent_version: 1 },
      headers: ORIGIN,
    });
    expect(edit.status(), await edit.text()).toBe(200);

    await page.goto('/inbox');
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav.getByRole('link', { name: 'In review' })).toHaveAttribute('aria-current', 'page');

    // Mention, two reviewable proposals, one confirmation — nothing else.
    await expect(page.getByTestId('inbox-item')).toHaveCount(4);
    await expect(page.getByText('Owner draft')).toHaveCount(0);
    await expect(page.getByText('v2 published')).toHaveCount(0);
    await expect(page.getByText('owner-draft-marker')).toHaveCount(0);

    // The mention names its artifact, who mentioned the viewer, and links to the exact comment.
    const mention = inboxRow(page, 'mention');
    await expect(mention).toContainText('Mention');
    await expect(mention).toContainText('Inbox roadmap');
    await expect(mention).toContainText('You were mentioned by inbox-contrib@example.com.');
    await expect(mention.getByRole('link')).toHaveAttribute('href', `/a/${artifact.slug}?comment=${(await mention.getAttribute('data-id'))!}`);
    await expect(mention.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
    await expect(mention.getByTestId('inbox-dismiss')).toBeVisible();

    // The owner's agent submission is reviewable by the owner; the reason says so and the link
    // opens that exact proposal's diff.
    const agentRow = inboxRow(page, 'proposal').filter({ hasText: 'Agent tidy' });
    await expect(agentRow).toContainText('Your agent proposed this change');
    await expect(agentRow).toContainText('on Inbox roadmap');
    await expect(agentRow.getByRole('link', { name: 'Agent tidy' })).toHaveAttribute(
      'href',
      `/a/${artifact.slug}?proposals=1&proposal=${agentProposal.id}`,
    );
    await expect(agentRow.getByTestId('inbox-dismiss')).toHaveCount(0);

    const webRow = inboxRow(page, 'proposal').filter({ hasText: 'Tidy copy' });
    await expect(webRow).toContainText('inbox-contrib@example.com proposed this change');
    await expect(webRow.getByRole('link', { name: 'Tidy copy' })).toHaveAttribute(
      'href',
      `/a/${artifact.slug}?proposals=1&proposal=${webProposal.id}`,
    );
    // No diff content travels with the list.
    await expect(page.getByText('agent-body-marker')).toHaveCount(0);
    await expect(page.getByText('proposed-body-marker')).toHaveCount(0);

    // The confirmation carries its reason, expiry, and the existing decision route; the decision
    // itself (code, approve/deny) is not on the inbox.
    const confirmation = inboxRow(page, 'confirmation');
    await expect(confirmation).toContainText('Confirmation');
    await expect(confirmation).toContainText('Your agent requested this action; approve or deny it before it expires.');
    await expect(confirmation).toContainText('expires ');
    await expect(confirmation.getByRole('link')).toHaveAttribute('href', `/confirm/${pending.id}`);
    await expect(confirmation.getByTestId('inbox-dismiss')).toHaveCount(0);
    await expect(page.getByTestId('confirmation-code')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Deny', exact: true })).toHaveCount(0);

    // Follow the proposal link: the artifact page opens the drawer on exactly that diff.
    await agentRow.getByRole('link', { name: 'Agent tidy' }).click();
    // The link names exactly that proposal; the page then records the open review view itself.
    await expect.poll(() => {
      const url = new URL(page.url());
      return `${url.pathname} ${[...url.searchParams].map(([k, v]) => `${k}=${v}`).sort().join("&")}`;
    }).toBe(`/a/${artifact.slug} proposal=${agentProposal.id}&view=review`);
    await expect(page.getByTestId('proposals-drawer')).toBeVisible();
    await expect(page.getByTestId('proposals-drawer')).toContainText('Agent tidy');
    await expect(page.getByTestId('proposal-diff')).toContainText('agent-body-marker');
    await expect(page.getByTestId('proposal-diff')).not.toContainText('proposed-body-marker');

    // Follow the confirmation link: the decision page, with its code and controls.
    await page.goto('/inbox');
    await inboxRow(page, 'confirmation').getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/confirm/${pending.id}$`));
    await expect(page.getByRole('heading', { name: 'Confirm agent action' })).toBeVisible();
    await expect(page.getByTestId('confirmation-code')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Deny', exact: true })).toBeVisible();

    // The Inbox is the single confirmation queue. An old /confirmations bookmark lands here with
    // history replacement (Back returns to the page before the bookmark, never to the retired
    // list), the nav offers no second queue, and the live count — one confirmation — sits on the
    // Inbox link with an explanation of what it counts.
    await page.goto('/settings');
    await page.goto('/confirmations');
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/settings$/);

    await page.goto('/confirmations');
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(inboxRow(page, 'confirmation', pending.id)).toBeVisible();
    await expect(nav.getByRole('link', { name: /Confirmations/ })).toHaveCount(0);
    const inboxLink = nav.getByRole('link', { name: /In review/ });
    await expect(inboxLink).toHaveAttribute('aria-current', 'page');
    await expect(inboxLink).toContainText('1 confirmation waiting for your review');
    const badge = inboxLink.getByTestId('confirmations-badge');
    await expect(badge).toHaveText('1');
    await expect(badge).toHaveAttribute('title', '1 confirmation waiting for your review');

    // The row still opens the decision page, with its code and controls.
    await inboxRow(page, 'confirmation', pending.id).getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/confirm/${pending.id}$`));
    await expect(page.getByTestId('confirmation-code')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  });

  test('follows a mention to its exact comment thread and dismisses it for this user only', async ({
    page,
    context,
    browser,
  }) => {
    await signIn(context, 'inbox-mention-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Mention target',
      type: 'text/markdown',
      content: '# Mention target\n\nBody.\n',
    });
    await share(context.request, artifact.slug, ['inbox-mention-editor@example.com'], 'editor');
    // The mentioned editor must exist (and activate the grant) before the comment names them.
    const editor = await browser.newContext();
    await signIn(editor, 'inbox-mention-editor@example.com');
    // One comment addresses both the owner and the editor; a second, resolved thread leaves the inbox.
    const mention = await addComment(
      context.request,
      artifact.slug,
      '@inbox-mention-editor@example.com @inbox-mention-owner@example.com please review this thread',
    );
    const resolved = await addComment(context.request, artifact.slug, '@inbox-mention-owner@example.com already handled');
    await resolveComment(context.request, artifact.slug, resolved.id);

    await page.goto('/inbox');
    const ownerRow = inboxRow(page, 'mention', mention.id);
    await expect(ownerRow).toBeVisible();
    await expect(ownerRow).toContainText('You were mentioned by inbox-mention-owner@example.com.');
    await expect(ownerRow).toContainText('Mention target');
    await expect(ownerRow.getByRole('link', { name: 'Mention target' })).toHaveAttribute(
      'href',
      `/a/${artifact.slug}?comment=${mention.id}`,
    );
    await expect(inboxRow(page, 'mention', resolved.id)).toHaveCount(0);
    await expect(page.getByTestId('inbox-dismiss')).toHaveCount(1);

    // The link lands on the artifact with the comments rail open on exactly that comment.
    await ownerRow.getByRole('link', { name: 'Mention target' }).click();
    await expect(page).toHaveURL(new RegExp(`/a/${artifact.slug}\\?comment=${mention.id}$`));
    const bubble = page.locator(`[data-comment-id="${mention.id}"]`);
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveAttribute('data-review-target', 'true');
    await expect(bubble).toContainText('please review this thread');

    // The editor dismisses their copy of the mention; the write is what removes the row.
    const editorPage = await editor.newPage();
    await editorPage.goto('/inbox');
    const editorRow = inboxRow(editorPage, 'mention', mention.id);
    await expect(editorRow).toContainText('You were mentioned by inbox-mention-owner@example.com.');
    const dismissed = editorPage.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' &&
        response.url().endsWith(`/api/v1/inbox/mentions/${mention.id}`),
    );
    await editorRow.getByTestId('inbox-dismiss').click();
    expect((await dismissed).status()).toBe(200);
    await expect(editorRow).toHaveCount(0);

    // Persisted across a reload, and personal: the owner still sees the same mention on revisit.
    await editorPage.reload();
    await expect(inboxRow(editorPage, 'mention', mention.id)).toHaveCount(0);
    await page.goto('/inbox');
    await expect(inboxRow(page, 'mention', mention.id)).toBeVisible();

    // Only a mention the caller receives can be dismissed; the server refuses anything else.
    const refused = await editor.request.delete(`/api/v1/inbox/mentions/${resolved.id}`, { headers: ORIGIN });
    expect(refused.status()).toBe(404);
    await editor.close();
  });

  test('shows the empty state, retries a failed load on revisit, and pages through the cursor', async ({ page, context }) => {
    await signIn(context, 'inbox-states@example.com');
    await page.goto('/inbox');
    await expect(page.getByTestId('empty-state')).toBeVisible();
    await expect(page.getByTestId('empty-state')).toContainText('Nothing is waiting for you');
    await expect(page.getByRole('alert')).toHaveCount(0);

    const firstPage = {
      items: [
        mockItem('confirmation', '11111111-1111-4111-8111-111111111111', 'Share mock'),
        mockItem('proposal', '22222222-2222-4222-8222-222222222222', 'Mock proposal'),
      ],
      next_cursor: 'cursor-two',
    };
    const lastPage = {
      items: [mockItem('mention', '33333333-3333-4333-8333-333333333333', 'Mock artifact')],
      next_cursor: null,
    };

    // Clicking the Inbox nav link while already on /inbox is a revisit: the page reloads, and a
    // failed load shows only a retryable alert — never the empty state beside it.
    let fail = true;
    await page.route(/\/api\/v1\/inbox(\?|$)/, async (route) => {
      if (fail) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'internal_error', message: 'Backend temporarily unavailable.' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(firstPage),
      });
    });
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'In review' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Backend temporarily unavailable.');
    await expect(page.getByTestId('empty-state')).toHaveCount(0);

    fail = false;
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByTestId('inbox-item')).toHaveCount(2);

    // Load more sends the opaque cursor back and appends the next page; the control goes away
    // once the server says there is no further page.
    let seenCursor: string | null = null;
    await page.route(/\/api\/v1\/inbox\?.*cursor=/, async (route) => {
      seenCursor = new URL(route.request().url()).searchParams.get('cursor');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(lastPage),
      });
    });
    await page.getByTestId('inbox-load-more').click();
    await expect(page.getByTestId('inbox-item')).toHaveCount(3);
    expect(seenCursor).toBe('cursor-two');
    await expect(page.getByTestId('inbox-item').last()).toHaveAttribute('data-kind', 'mention');
    await expect(page.getByTestId('inbox-load-more')).toHaveCount(0);
  });

  test('dismisses the last visible row while later pages remain: fetches the next page in place and keeps it reachable', async ({
    page,
    context,
  }) => {
    await signIn(context, 'inbox-fill@example.com');
    const only = mockItem('mention', '44444444-4444-4444-8444-444444444444', 'Only visible mention');
    const later = mockItem('proposal', '55555555-5555-4555-8555-555555555555', 'Later proposal');
    await page.route(/\/api\/v1\/inbox(\?|$)/, async (route) => {
      await route.fulfill(json(200, { items: [only], next_cursor: 'cursor-next' }));
    });
    await page.route(/\/api\/v1\/inbox\/mentions\//, async (route) => {
      await route.fulfill(json(200, { ok: true, id: only.id }));
    });
    // The in-place fetch of the next page fails once, then succeeds.
    let nextPageAttempts = 0;
    await page.route(/\/api\/v1\/inbox\?.*cursor=/, async (route) => {
      nextPageAttempts += 1;
      await route.fulfill(
        nextPageAttempts === 1
          ? json(500, { error: 'internal_error', message: 'Backend temporarily unavailable.' })
          : json(200, { items: [later], next_cursor: null }),
      );
    });

    await page.goto('/inbox');
    await expect(page.getByTestId('inbox-item')).toHaveCount(1);
    await page.getByTestId('inbox-dismiss').click();

    // Nothing is visible, but later pages exist: the next page was requested on its own (with the
    // cursor), the empty state never claims the inbox is empty, and the failed fetch leaves the
    // pager reachable.
    await expect(page.getByTestId('inbox-load-more-error')).toContainText('Backend temporarily unavailable.');
    expect(nextPageAttempts).toBe(1);
    await expect(page.getByTestId('empty-state')).toHaveCount(0);
    await expect(page.getByTestId('inbox-load-more')).toBeVisible();

    await page.getByTestId('inbox-load-more-error').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('inbox-load-more-error')).toHaveCount(0);
    await expect(page.getByTestId('inbox-item')).toHaveCount(1);
    await expect(page.getByTestId('inbox-item')).toHaveAttribute('data-id', later.id);
    await expect(page.getByTestId('empty-state')).toHaveCount(0);
    await expect(page.getByTestId('inbox-load-more')).toHaveCount(0);
  });
});
