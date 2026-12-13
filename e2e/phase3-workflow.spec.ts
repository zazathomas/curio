import { expect, test, type APIRequestContext } from '@playwright/test';
import { APP_ORIGIN, createAgentToken, signIn } from './helpers';
import {
  HttpMcpClient,
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_URI,
  MCP_APPS_PROTOCOL_VERSION,
  StdioMcpClient,
  readResourceOutcome,
  runCliGet,
  type McpToolDefinition,
  type McpToolResult,
  type McpWorkflowClient,
} from './phase3-clients';
import {
  mountAppsHost,
  openLateAppsHost,
  openPreloadedAppsHost,
  type AppsHostMount,
  type MountedAppsHost,
} from './mcp-app-hosts';

/**
 * Phase 3 phase-exit workflow, entirely offline.
 *
 * A real Streamable HTTP MCP Apps host creates a multi-file dashboard and renders the
 * trusted `ui://curio/preview.html` document for its exact immutable version. A second agent
 * reaches the artifact through the spawned `curio-mcp` stdio connector, inspects exactly one
 * bundle file through the bounded read, stages a one-file proposal, and its own browser host
 * renders the same trusted app. The HTTP host preloads its iframe and supports `ui/open-link`;
 * the stdio host mounts late and withholds `openLinks`, so the same click must fall back to the
 * exact URL instead. Both hosts also display a real Markdown preview excerpt with authored
 * markup kept inert, alongside the dashboard's link-only path.
 *
 * The human owner approves in the browser (the same drawer and merge route a reviewer uses),
 * and a brand-new context-free stdio session resumes from `curio://{slug}/handoff`. A plain
 * text-only HTTP host and a spawned CLI `get` both report the published version, and revocation
 * then removes the contributor's access.
 *
 * Every browser request outside localhost is aborted. The app never executes artifact code and
 * never reaches its parent document; both hosts verify the real Apps handshake. External GUI
 * certification (Claude Desktop, VS Code Copilot) is deliberately tracked as pending product
 * sign-off, not simulated here.
 */

const OWNER = 'phase3-workflow-owner@example.com';
const CONTRIBUTOR = 'phase3-workflow-contributor@example.com';
const DASHBOARD_TITLE = 'Phase 3 offline dashboard';
const RUNBOOK_TITLE = 'Phase 3 offline runbook';
const RUNBOOK_MARKER = 'RUNBOOK-V1-MARKER';
const RUNBOOK_CONTENT = [
  '# Phase 3 offline runbook',
  '',
  RUNBOOK_MARKER,
  '',
  '<img src=x onerror="window.__pwned = true">',
  '',
].join('\n');
const CHANGE_TITLE = 'Raise the dashboard headline';
const V1_HEADLINE = 'export const headline = "v1";\n';
const V2_HEADLINE = 'export const headline = "v2 reviewed";\n';

const dashboardFiles: Record<string, string> = {
  'index.html': [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Phase 3 dashboard</title></head>',
    '<body><main id="dashboard"><h1 id="headline"></h1></main>',
    '<script type="module" src="./app.js"></script>',
    '</body></html>',
    '',
  ].join('\n'),
  'app.js': [
    V1_HEADLINE.trim(),
    'const headline = document.getElementById("headline");',
    'if (headline) headline.textContent = window.__dashboardHeadline ?? "v1";',
    '',
  ].join('\n'),
  'data.json': '{"rows":[{"label":"north","value":12}]}\n',
};

function pinnedUrl(slug: string, version: number): string {
  return new URL(`/a/${slug}/v/${version}`, APP_ORIGIN).toString();
}

function toolNamed(tools: McpToolDefinition[], name: string): McpToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  expect(tool, `${name} should be advertised`).toBeDefined();
  return tool as McpToolDefinition;
}

function structured(result: McpToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
  return result.structuredContent ?? {};
}

function boundedRead(result: McpToolResult): Record<string, unknown> {
  const read = structured(result).read as Record<string, unknown> | undefined;
  expect(read, 'a bounded read should carry the read projection').toBeDefined();
  return read as Record<string, unknown>;
}

function previewMeta(result: McpToolResult): Record<string, unknown> {
  const meta = result._meta;
  expect(meta, 'an Apps host should receive trusted preview metadata').toBeDefined();
  expect(meta?.ui).toEqual({ resourceUri: MCP_APP_RESOURCE_URI });
  const preview = meta?.['curio/preview'] as Record<string, unknown> | undefined;
  expect(preview, 'the trusted preview payload should be present').toBeDefined();
  return preview as Record<string, unknown>;
}

async function renderHost(
  host: MountedAppsHost,
  expected: {
    title: string;
    version: number;
    url: string;
    mount?: AppsHostMount;
    openLinks?: boolean;
    unavailable?: boolean;
    previewText?: string;
    previewMarkup?: string;
  },
): Promise<void> {
  const frame = host.frame;
  await expect(frame.locator('#app')).toHaveAttribute('data-state', 'ready');
  await expect(frame.locator('#title')).toHaveText(expected.title);
  await expect(frame.locator('#version')).toHaveText(`v${expected.version}`);
  await expect(frame.locator('#open')).toHaveAttribute('href', expected.url);
  await expect(frame.locator('#status')).toContainText(`pinned to version ${expected.version}`);
  if (expected.unavailable === true) {
    await expect(frame.locator('#status')).toContainText('static preview unavailable');
    await expect(frame.locator('#preview')).toBeHidden();
  }
  if (expected.previewText !== undefined) {
    await expect(frame.locator('#preview')).toBeVisible();
    await expect(frame.locator('#preview')).toContainText(expected.previewText);
  }
  if (expected.previewMarkup !== undefined) {
    // Authored markup is text: it must appear literally in the inert <pre>, never as an element.
    await expect(frame.locator('#preview')).toContainText(expected.previewMarkup);
  }
  const state = await host.state();
  expect(state.ready).toBe(true);
  expect(state.protocolVersion).toBe(MCP_APPS_PROTOCOL_VERSION);
  expect(state.received.slice(0, 2)).toEqual(['ui/initialize', 'ui/notifications/initialized']);
  expect(state.origins.length).toBeGreaterThan(0);
  expect(new Set(state.origins)).toEqual(new Set(['null']));
  expect(await host.frameOrigin()).toBe('null');
  expect(state.mount).toBe(expected.mount ?? 'preloaded');
  expect(state.openLinksEnabled).toBe(expected.openLinks !== false);
  expect(state.openLinks).toEqual([]);
  expect(await host.pwned()).toBe(false);
  const canReachParent = await frame.locator('body').evaluate(() => {
    try {
      return window.parent.document !== null;
    } catch {
      return false;
    }
  });
  expect(canReachParent, 'the trusted app must not reach its host document').toBe(false);
}

async function clickExactVersion(host: MountedAppsHost, expectedUrl: string): Promise<void> {
  await host.frame.locator('#open').click();
  await expect.poll(async () => (await host.state()).openLinks.length).toBe(1);
  expect((await host.state()).openLinks[0]).toEqual({ url: expectedUrl, allowed: true });
}

async function clickUrlFallback(host: MountedAppsHost, expectedUrl: string): Promise<void> {
  await host.frame.locator('#open').click();
  await expect(host.frame.locator('#status')).toContainText('cannot open links');
  await expect(host.frame.locator('#status')).toContainText(expectedUrl);
  // Without the capability the app must not send a navigation request to the host.
  expect((await host.state()).openLinks).toEqual([]);
}

async function appResource(client: McpWorkflowClient): Promise<string> {
  const html = await client.readAppHtml();
  expect(html).toContain('curio-preview');
  expect(html).toContain('ui/open-link');
  expect(html).toContain("default-src 'none'");
  return html;
}

async function currentVersion(request: APIRequestContext, slug: string): Promise<number> {
  const response = await request.get(`/api/v1/artifacts/${slug}`);
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { current_version: number }).current_version;
}

test.describe('Phase 3 offline MCP Apps release workflow', () => {
  test.describe.configure({ timeout: 240_000 });

  test('HTTP and stdio hosts preview, revise, approve, hand off, and deny after revocation', async ({
    page,
    context,
    browser,
  }) => {
    test.info().annotations.push({
      type: 'manual-host-acceptance',
      description:
        'Pending by design: Claude Desktop and VS Code Copilot GUI sign-off is tracked separately; this offline spec simulates neither host.',
    });
    await signIn(context, OWNER);
    const ownerToken = await createAgentToken(context.request, ['curio:read', 'curio:write']);
    const http = new HttpMcpClient(context.request, ownerToken, 'phase3-http-apps-host');
    const plain = new HttpMcpClient(context.request, ownerToken, 'phase3-plaintext-host');
    const contributorContext = await browser.newContext();
    let stdio: StdioMcpClient | undefined;
    let handoffClient: StdioMcpClient | undefined;

    try {
      // --- HTTP MCP Apps host: discovery, trusted app, and the dashboard creation. ---
      await http.initialize({ apps: true });
      const httpTools = await http.listTools();
      expect(toolNamed(httpTools, 'curio_get')._meta).toEqual({
        ui: { resourceUri: MCP_APP_RESOURCE_URI, visibility: ['model', 'app'] },
      });
      expect(toolNamed(httpTools, 'curio_create')).not.toHaveProperty('_meta');
      const httpTemplates = await http.listResourceTemplates();
      expect(httpTemplates.map((template) => template.uriTemplate)).toContain('curio://{slug}/handoff');
      const httpAppHtml = await appResource(http);
      const httpResource = await http.readResource(MCP_APP_RESOURCE_URI);
      expect(httpResource.contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);

      const created = structured(
        await http.callTool('curio_create', {
          title: DASHBOARD_TITLE,
          type: 'text/html',
          files: dashboardFiles,
          change_note: 'Initial dashboard',
        }),
      );
      const slug = String(created.slug);
      expect(created.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      expect(created.version).toBe(1);

      const v1 = await http.callTool('curio_get', { artifact: slug, preview_only: true });
      expect(JSON.stringify(v1)).not.toContain('app.js');
      const v1Preview = previewMeta(v1);
      expect(v1Preview).toMatchObject({
        schema: 1,
        kind: 'curio.preview',
        slug,
        title: DASHBOARD_TITLE,
        type: 'text/html',
        version: 1,
        url: pinnedUrl(slug, 1),
      });
      // Executable HTML bundles are never turned into inert preview text.
      expect(v1Preview.preview).toMatchObject({
        available: false,
        text: null,
        truncated: false,
      });

      // A real Markdown document gives both hosts an actual inert text excerpt to render.
      const runbook = structured(
        await http.callTool('curio_create', {
          title: RUNBOOK_TITLE,
          type: 'text/markdown',
          content: RUNBOOK_CONTENT,
          change_note: 'Offline runbook',
        }),
      );
      const runbookSlug = String(runbook.slug);
      const runbookV1 = await http.callTool('curio_get', { artifact: runbookSlug, preview_only: true });
      const runbookPreview = previewMeta(runbookV1);
      expect(runbookPreview).toMatchObject({
        slug: runbookSlug,
        title: RUNBOOK_TITLE,
        version: 1,
        url: pinnedUrl(runbookSlug, 1),
        preview: { available: true, truncated: false },
      });
      const runbookText = String((runbookPreview.preview as Record<string, unknown>).text);
      expect(runbookText).toContain(RUNBOOK_MARKER);
      expect(runbookText).toContain('<img src=x onerror=');

      // HTTP host shape: an iframe preloaded in the document and `ui/open-link` supported.
      const httpHost = await openPreloadedAppsHost(page, {
        appHtml: httpAppHtml,
        slug,
        version: 1,
        expectedUrl: pinnedUrl(slug, 1),
        result: v1,
      });
      await renderHost(httpHost, {
        title: DASHBOARD_TITLE,
        version: 1,
        url: pinnedUrl(slug, 1),
        mount: 'preloaded',
        openLinks: true,
        unavailable: true,
      });
      await clickExactVersion(httpHost, pinnedUrl(slug, 1));
      expect(httpHost.blocked).toEqual([]);

      // The same preloaded host renders the Markdown excerpt, while the markup stays inert.
      const httpRunbookHost = await mountAppsHost(
        page,
        {
          slug: runbookSlug,
          version: 1,
          expectedUrl: pinnedUrl(runbookSlug, 1),
          result: runbookV1,
          mount: 'preloaded',
          openLinks: true,
        },
        httpHost.blocked,
      );
      await renderHost(httpRunbookHost, {
        title: RUNBOOK_TITLE,
        version: 1,
        url: pinnedUrl(runbookSlug, 1),
        mount: 'preloaded',
        openLinks: true,
        previewText: RUNBOOK_MARKER,
        previewMarkup: '<img src=x onerror=',
      });
      await clickExactVersion(httpRunbookHost, pinnedUrl(runbookSlug, 1));
      expect(httpRunbookHost.blocked).toEqual([]);

      // --- A text-only host keeps the legacy result and sees no UI metadata. ---
      await plain.initialize({ apps: false });
      const plainTools = await plain.listTools();
      expect(toolNamed(plainTools, 'curio_get')).not.toHaveProperty('_meta');
      const plainV1 = await plain.callTool('curio_get', { artifact: slug });
      expect(plainV1._meta).toBeUndefined();
      const plainV1Data = structured(plainV1);
      expect(plainV1Data.current_version).toBe(1);
      expect(plainV1Data.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      expect(String(plainV1.content?.[0]?.text ?? '')).toContain(`${APP_ORIGIN}/a/${slug}`);

      // --- Invite a second agent to both artifacts and let it activate the grants. ---
      for (const target of [slug, runbookSlug]) {
        const invited = await context.request.post(`/api/v1/artifacts/${target}/share`, {
          data: { emails: [CONTRIBUTOR], role: 'contributor' },
          headers: { origin: APP_ORIGIN },
        });
        expect(invited.ok(), await invited.text()).toBeTruthy();
      }
      await signIn(contributorContext, CONTRIBUTOR);
      const contributorToken = await createAgentToken(contributorContext.request, [
        'curio:read',
        'curio:write',
      ]);

      // --- stdio MCP Apps host: same discovery and app, real spawned connector. ---
      stdio = new StdioMcpClient({ baseUrl: APP_ORIGIN, token: contributorToken });
      await stdio.initialize({ apps: true });
      const stdioTools = await stdio.listTools();
      expect(toolNamed(stdioTools, 'curio_get')._meta).toEqual({
        ui: { resourceUri: MCP_APP_RESOURCE_URI, visibility: ['model', 'app'] },
      });
      const stdioTemplates = await stdio.listResourceTemplates();
      expect(stdioTemplates.map((template) => template.uriTemplate)).toContain('curio://{slug}/handoff');
      const stdioAppHtml = await appResource(stdio);
      expect(stdioAppHtml).toBe(httpAppHtml);

      // The bounded read transfers exactly one file, and its preview is pinned to that version.
      const oneFile = await stdio.callTool('curio_get', { artifact: slug, file: 'app.js' });
      const oneFileRead = boundedRead(oneFile);
      expect(oneFileRead).toMatchObject({
        mode: 'file',
        version: 1,
        bundle: true,
        file: 'app.js',
      });
      expect(String(oneFileRead.source)).toContain('v1');
      expect(String(oneFileRead.source)).not.toContain('v2 reviewed');
      expect(String(oneFileRead.source)).not.toContain('data.json');
      const oneFilePreview = previewMeta(oneFile);
      expect(oneFilePreview).toMatchObject({
        version: 1,
        slug,
        url: pinnedUrl(slug, 1),
        preview: { available: false, text: null },
      });

      const stdioPreview = await stdio.callTool('curio_get', { artifact: slug, preview_only: true });
      expect(JSON.stringify(stdioPreview)).not.toContain('app.js');
      const stdioPage = await context.newPage();
      // stdio host shape: the iframe is mounted late and `openLinks` is withheld.
      const stdioHost = await openLateAppsHost(stdioPage, {
        appHtml: stdioAppHtml,
        slug,
        version: 1,
        expectedUrl: pinnedUrl(slug, 1),
        result: stdioPreview,
      });
      await renderHost(stdioHost, {
        title: DASHBOARD_TITLE,
        version: 1,
        url: pinnedUrl(slug, 1),
        mount: 'late',
        openLinks: false,
        unavailable: true,
      });
      await clickUrlFallback(stdioHost, pinnedUrl(slug, 1));
      expect(stdioHost.blocked).toEqual([]);

      // The late host also renders a real Markdown excerpt from its own MCP result.
      const stdioRunbook = await stdio.callTool('curio_get', { artifact: runbookSlug, preview_only: true });
      const stdioRunbookPreview = previewMeta(stdioRunbook);
      expect(String((stdioRunbookPreview.preview as Record<string, unknown>).text)).toContain(
        RUNBOOK_MARKER,
      );
      const stdioRunbookHost = await mountAppsHost(
        stdioPage,
        {
          slug: runbookSlug,
          version: 1,
          expectedUrl: pinnedUrl(runbookSlug, 1),
          result: stdioRunbook,
          mount: 'late',
          openLinks: false,
        },
        stdioHost.blocked,
      );
      await renderHost(stdioRunbookHost, {
        title: RUNBOOK_TITLE,
        version: 1,
        url: pinnedUrl(runbookSlug, 1),
        mount: 'late',
        openLinks: false,
        previewText: RUNBOOK_MARKER,
        previewMarkup: '<img src=x onerror=',
      });
      await clickUrlFallback(stdioRunbookHost, pinnedUrl(runbookSlug, 1));
      expect(stdioRunbookHost.blocked).toEqual([]);

      // --- The contributor stages a one-file proposal against the exact base; nothing publishes. ---
      const staged = structured(
        await stdio.callTool('curio_propose', {
          artifact: slug,
          base_version: 1,
          title: CHANGE_TITLE,
          summary: 'Make the offline dashboard headline explicit.',
          patches: [
            {
              file: 'app.js',
              search: V1_HEADLINE.trim(),
              replace: V2_HEADLINE.trim(),
            },
          ],
        }),
      );
      expect(staged.proposal_id).toBeTruthy();
      expect(staged.base_version).toBe(1);
      expect(staged.status).toBe('proposal_created');
      const proposalId = String(staged.proposal_id);
      expect(await currentVersion(context.request, slug)).toBe(1);

      // The creator can still see the unchanged v1 through the original HTTP host.
      const stillV1 = structured(await http.callTool('curio_get', { artifact: slug }));
      expect(stillV1.current_version).toBe(1);
      expect((stillV1.version as { files?: Record<string, string> }).files?.['app.js']).toContain('v1');

      // --- Human approval in the browser publishes exactly the staged change. ---
      await page.goto(`/a/${slug}?proposals=1&proposal=${proposalId}`);
      const drawer = page.getByTestId('proposals-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId('proposal-accept')).toBeVisible();
      await drawer.getByTestId('proposal-accept').click();
      await expect(drawer).toContainText('merged v2');
      await expect.poll(() => currentVersion(context.request, slug)).toBe(2);
      // The human review page is the same page whose host route blocks off-box traffic.
      expect(httpHost.blocked, 'the human review page stayed offline').toEqual([]);

      // --- Fresh, context-free stdio session: resume only from the handoff. ---
      handoffClient = new StdioMcpClient({ baseUrl: APP_ORIGIN, token: contributorToken });
      await handoffClient.initialize({ apps: true });
      const handoff = await handoffClient.readResource(`curio://${slug}/handoff`);
      expect(handoff.contents).toHaveLength(1);
      expect(handoff.contents[0]?.uri).toBe(`curio://${slug}/handoff`);
      expect(handoff.contents[0]?.mimeType).toBe('text/plain');
      const handoffText = handoff.contents[0]?.text ?? '';
      expect(handoffText).toContain(`curio handoff: curio://${slug}/handoff`);
      expect(handoffText).toContain(`slug: ${slug}`);
      expect(handoffText).toContain('version: 2');
      expect(handoffText).toContain('manifest: bundle files=3');
      expect(handoffText).toContain('app.js');
      expect(handoffText).toContain('pending_proposals: none open');
      expect(handoffText).toContain('<untrusted_artifact_handoff>');
      expect(handoffText.match(/<\/untrusted_artifact_handoff>/g)).toHaveLength(1);
      // Metadata only: the handoff names the work, it never returns bundle source or staged bytes.
      expect(handoffText).not.toContain('v2 reviewed');
      expect(handoffText).not.toContain('"rows"');

      const v2File = boundedRead(
        await handoffClient.callTool('curio_get', { artifact: slug, file: 'app.js', version: 2 }),
      );
      expect(v2File).toMatchObject({ mode: 'file', version: 2, file: 'app.js' });
      expect(String(v2File.source)).toContain('v2 reviewed');
      const v2Preview = previewMeta(await handoffClient.callTool('curio_get', { artifact: slug }));
      expect(v2Preview).toMatchObject({ version: 2, url: pinnedUrl(slug, 2) });
      const v2HandoffHash = /content_sha256: ([a-f0-9]{64})/.exec(handoffText)?.[1];
      expect(v2Preview.content_sha256).toBe(v2HandoffHash);

      // Historical results stay exact after publication.
      const historical = boundedRead(
        await handoffClient.callTool('curio_get', { artifact: slug, file: 'app.js', version: 1 }),
      );
      expect(historical).toMatchObject({ mode: 'file', version: 1, file: 'app.js' });
      expect(String(historical.source)).toContain('v1');
      expect(String(historical.source)).not.toContain('v2 reviewed');
      const historicalFull = await handoffClient.callTool('curio_get', { artifact: slug, version: 1, preview_only: true });
      expect(JSON.stringify(historicalFull)).not.toContain('app.js');
      expect(previewMeta(historicalFull)).toMatchObject({ version: 1, url: pinnedUrl(slug, 1) });

      // A browser host can still pin and display the historical version while v2 is live.
      const historicalPage = await context.newPage();
      const historicalHost = await openPreloadedAppsHost(historicalPage, {
        appHtml: httpAppHtml,
        slug,
        version: 1,
        expectedUrl: pinnedUrl(slug, 1),
        result: historicalFull,
      });
      await renderHost(historicalHost, {
        title: DASHBOARD_TITLE,
        version: 1,
        url: pinnedUrl(slug, 1),
        mount: 'preloaded',
        openLinks: true,
        unavailable: true,
      });
      expect(historicalHost.blocked).toEqual([]);

      // The text-only host remains useful and sees the published version and browser URL.
      const plainV2 = await plain.callTool('curio_get', { artifact: slug });
      expect(plainV2._meta).toBeUndefined();
      const plainV2Data = structured(plainV2);
      expect(plainV2Data.current_version).toBe(2);
      expect(plainV2Data.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      const plainVersion = plainV2Data.version as { version: number; files: Record<string, string> | null };
      expect(plainVersion.version).toBe(2);
      expect(plainVersion.files?.['app.js']).toContain('v2 reviewed');

      // --- Spawned CLI fallback: the same version and canonical browser URL. ---
      const cli = await runCliGet({
        baseUrl: APP_ORIGIN,
        token: contributorToken,
        slug,
        version: 2,
        json: true,
      });
      expect(cli.code, cli.stderr).toBe(0);
      const cliArtifact = JSON.parse(cli.stdout) as {
        slug: string;
        url: string;
        current_version: number;
        version: { version: number; files: Record<string, string> | null } | null;
      };
      expect(cliArtifact.slug).toBe(slug);
      expect(cliArtifact.current_version).toBe(2);
      expect(cliArtifact.version?.version).toBe(2);
      expect(cliArtifact.version?.files?.['app.js']).toContain('v2 reviewed');
      expect(cliArtifact.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      expect(cli.stdout).not.toContain(contributorToken);

      // --- Revocation: the contributor's next handoff and bounded read fail uniformly. ---
      const revoked = await context.request.post(`/api/v1/artifacts/${slug}/revoke`, {
        data: { emails: [CONTRIBUTOR] },
        headers: { origin: APP_ORIGIN },
      });
      expect(revoked.ok(), await revoked.text()).toBeTruthy();

      const deniedRead = await handoffClient.callTool('curio_get', { artifact: slug, file: 'app.js' });
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.structuredContent?.error).toBe('access_denied');
      expect(JSON.stringify(deniedRead)).not.toContain(DASHBOARD_TITLE);
      const deniedHandoff = await readResourceOutcome(handoffClient, `curio://${slug}/handoff`);
      expect(deniedHandoff.error, 'a revoked handoff must not return contents').toBeDefined();
      expect(deniedHandoff.contents).toBeUndefined();
      expect(deniedHandoff.error?.message ?? '').not.toContain(DASHBOARD_TITLE);
      expect(deniedHandoff.error?.message ?? '').not.toContain(CHANGE_TITLE);

      // The owner still reads the published result and the canonical URL.
      const ownerAfterRevoke = structured(await http.callTool('curio_get', { artifact: slug }));
      expect(ownerAfterRevoke.current_version).toBe(2);
      expect(ownerAfterRevoke.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      expect((ownerAfterRevoke.version as { files?: Record<string, string> }).files?.['app.js']).toContain(
        'v2 reviewed',
      );
      expect(page.url()).toContain(`/a/${slug}`);
      // The approval page was itself offline: no off-box request was attempted.
      expect(httpHost.blocked).toEqual([]);
    } finally {
      await handoffClient?.close();
      await stdio?.close();
      await contributorContext.close();
      await plain.close();
      await http.close();
    }
  });
});
