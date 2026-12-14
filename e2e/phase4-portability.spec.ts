/**
 * Phase 4 portability proof, entirely offline.
 *
 * Agent A (a real Streamable HTTP MCP host) creates a three-file dashboard bundle; agent B
 * (the spawned `curio-mcp` stdio connector) stages a one-file proposal; the human owner
 * approves it in the real browser drawer. A third, fresh stdio host resumes only from
 * `curio://{slug}/handoff`, proving the release metadata is enough to continue without any
 * prior session.
 *
 * The signed-in human CLI then exports that exact version (history and comments as separate
 * opt-ins) and imports it into an isolated second deployment with its own database/schema,
 * asset directory, session secret and port. The archive is decoded with the server's bounded
 * reader so the manifest, inventory hashes and source digest are verified rather than trusted.
 * The imported copy is a private v1 with the same source hash and re-validated assets, and it
 * renders in a browser with every non-local request aborted.
 *
 * The rules for a phase-exit portability proof are checked explicitly: the original URL,
 * history and grants stay intact, editing the imported copy does not touch the source, the
 * original deployment still owns its assets, and revocation removes the contributor's
 * handoff/read uniformly.
 *
 * `scripts/phase4-postgres-browser.sh` runs this same spec against a disposable Postgres 16
 * instance (one isolated schema per deployment). The default Playwright run keeps using SQLite.
 */

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { APP_ORIGIN, RENDER_ORIGIN, blockExternal, createAgentToken, createArtifact, signIn } from './helpers';
import {
  HttpMcpClient,
  StdioMcpClient,
  readResourceOutcome,
  runCliExport,
  runCliImport,
  type McpToolResult,
} from './phase3-clients';
import {
  CHANGE_TITLE,
  COMMENT_BODY,
  CONTRIBUTOR_EMAIL,
  DASHBOARD_TITLE,
  OWNER_EMAIL,
  TARGET_ORIGIN,
  V1_LINE,
  V1_MARKER,
  V2_LINE,
  V2_MARKER,
  artifactView,
  dashboardFiles,
  mintToken,
  readArchive,
  signInHost,
  uploadAsset,
  versionNumbers,
} from './phase4-fixtures';

function structured(result: McpToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
  return result.structuredContent ?? {};
}

function boundedRead(result: McpToolResult): Record<string, unknown> {
  const read = structured(result).read as Record<string, unknown> | undefined;
  expect(read, 'a bounded read should carry the read projection').toBeDefined();
  return read as Record<string, unknown>;
}

interface SharingView {
  grants: { principal: string; role: string; status: string }[];
}

async function sharing(
  request: APIRequestContext,
  origin: string,
  slug: string,
): Promise<SharingView> {
  const response = await request.get(`${origin}/api/v1/artifacts/${slug}/sharing`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as SharingView;
}

test.describe('Phase 4 portable release workflow', () => {
  test.describe.configure({ timeout: 300_000 });

  for (const [label, type] of [
    ['Markdown', 'text/markdown'], ['Slides', 'application/vnd.curio.slides'],
    ['HTML', 'text/html'], ['React', 'application/vnd.curio.react'],
  ] as const) {
    test(label + ' keeps uploaded images local without changing the source', async ({ browser, context }) => {
      const destination = await browser.newContext();
      try {
        const email = 'transfer-' + label.toLowerCase() + '@example.com';
        await signIn(context, email);
        await signInHost(destination, email, TARGET_ORIGIN);
        const react = type === 'application/vnd.curio.react';
        const executable = react || type === 'text/html';
        const { slug } = await createArtifact(context.request, {
          type, title: label + ' source', content: react ? 'export default function App(){return <p>Draft</p>}' : '# Draft',
        });
        const asset = await uploadAsset(context.request, APP_ORIGIN, slug);
        const src = asset.url;
        const image = '<img alt="Portable badge" src="' + src + '" />';
        const content = react ? 'export default function App(){return ' + image + '}'
          : executable ? '<style>main{background-image:url("' + src + '")}</style><main>' + image + '</main>'
            : '# Page\n\n![Portable badge](' + src + ')';
        const endpoint = '/api/v1/artifacts/' + slug;
        const updated = await context.request.put(endpoint, { headers: { origin: APP_ORIGIN }, data: { content, parent_version: 1 } });
        expect(updated.status()).toBe(200);
        const original = await artifactView(context.request, APP_ORIGIN, slug);
        const archive = await context.request.post(endpoint + '/portable', { headers: { origin: APP_ORIGIN }, data: {} });
        expect(archive.status()).toBe(200);
        const imported = await destination.request.post(TARGET_ORIGIN + '/api/v1/artifacts/import', {
          headers: { origin: TARGET_ORIGIN, 'content-type': 'application/zip' }, data: await archive.body(),
        });
        expect(imported.status()).toBe(201);
        const copy = await imported.json() as { slug: string; url: string; content_sha256: string };
        expect(copy.slug).not.toBe(slug);
        expect(copy.content_sha256).toBe(original.version?.content_sha256);
        const page = await destination.newPage();
        const blocked: string[] = [];
        await blockExternal(page, blocked);
        await page.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          if ([APP_ORIGIN, RENDER_ORIGIN].includes(url.origin) || url.pathname === src) {
            blocked.push(url.pathname);
            await route.abort();
          } else await route.fallback();
        });
        await page.goto(copy.url);
        const selector = 'img[alt="Portable badge"]';
        const badge = executable ? page.frameLocator('[data-testid="artifact-frame"]').locator(selector) : page.locator(selector);
        await expect(badge).toBeVisible();
        await expect.poll(() => badge.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
        if (type === 'text/html') {
          const main = page.frameLocator('[data-testid="artifact-frame"]').locator('main');
          const css = await main.evaluate((element) => getComputedStyle(element).backgroundImage);
          expect(css).toContain('/assets/' + asset.id + '/');
          expect(css).not.toContain(slug);
        }
        if (!executable) {
          const standalone = await destination.request.post(TARGET_ORIGIN + '/api/v1/artifacts/' + copy.slug + '/export', {
            headers: { origin: TARGET_ORIGIN }, data: { format: 'html' },
          });
          expect(standalone.status()).toBe(200);
          expect(await standalone.text()).toContain('data:image/png;base64,');
          const destPath = '/api/v1/artifacts/' + copy.slug + '/assets/' + asset.id;
          await expect(badge).toHaveAttribute('src', destPath);
          await page.getByTestId('artifact-more-menu').click();
          await page.getByTestId('enter-edit-mode').click();
          const editor = page.getByTestId(label === 'Markdown' ? 'markdown-collab-editor' : 'slide-preview');
          const edited = editor.locator(selector);
          await expect(edited).toHaveAttribute('src', destPath);
          await expect.poll(() => edited.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
        }
        expect(blocked).toEqual([]);
        expect((await artifactView(destination.request, TARGET_ORIGIN, copy.slug)).version?.content_sha256).toBe(copy.content_sha256);
      } finally {
        await destination.close();
      }
    });
  }

  test('agents revise, the browser approves, a fresh host resumes, and the CLI moves the copy offline', async ({
    page,
    context,
    browser,
  }) => {
    test.info().annotations.push({
      type: 'disposable-postgres',
      description:
        'scripts/phase4-postgres-browser.sh runs this exact spec against a throwaway Postgres 16 container with one isolated schema per deployment; the default run uses SQLite.',
    });

    const workDir = await mkdtemp(path.join(tmpdir(), 'curio-phase4-portable-'));
    const archivePath = path.join(workDir, 'dashboard.curio.zip');
    const contributorContext = await browser.newContext();
    const targetContext = await browser.newContext();
    const anonymousContext = await browser.newContext();
    let http: HttpMcpClient | undefined;
    let agentB: StdioMcpClient | undefined;
    let handoffHost: StdioMcpClient | undefined;

    try {
      // --- Agent A creates the dashboard through the real Streamable HTTP MCP transport. ---
      await signIn(context, OWNER_EMAIL);
      const ownerToken = await createAgentToken(context.request, [
        'curio:read',
        'curio:write',
        'curio:export',
      ]);
      http = new HttpMcpClient(context.request, ownerToken, 'phase4-owner-agent');
      await http.initialize({ apps: true });

      const created = structured(
        await http.callTool('curio_create', {
          title: DASHBOARD_TITLE,
          type: 'text/html',
          files: dashboardFiles,
          change_note: 'Phase 4 baseline dashboard',
        }),
      );
      const slug = String(created.slug);
      expect(created.version).toBe(1);
      expect(created.url).toBe(`${APP_ORIGIN}/a/${slug}`);

      // A clean image asset and an archive-only comment travel in the export, never into the import.
      const sourceAsset = await uploadAsset(context.request, APP_ORIGIN, slug);
      expect(sourceAsset.scan_state).toBe('clean');
      const added = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/comments`, {
        data: { body: COMMENT_BODY },
        headers: { origin: APP_ORIGIN },
      });
      expect(added.status(), await added.text()).toBe(201);

      // --- Agent B activates a contributor grant and stages a one-file proposal. ---
      const invited = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/share`, {
        data: { emails: [CONTRIBUTOR_EMAIL], role: 'contributor' },
        headers: { origin: APP_ORIGIN },
      });
      expect(invited.ok(), await invited.text()).toBeTruthy();
      await signIn(contributorContext, CONTRIBUTOR_EMAIL);
      const contributorToken = await createAgentToken(contributorContext.request, [
        'curio:read',
        'curio:write',
      ]);
      agentB = new StdioMcpClient({
        baseUrl: APP_ORIGIN,
        token: contributorToken,
        clientName: 'phase4-agent-b',
      });
      await agentB.initialize({ apps: true });

      // The revised file also embeds the uploaded image through the same artifact-relative
      // reference the editor writes, so the imported copy must resolve it on its own host.
      const badgeSource = [
        `const badge = document.createElement('img');`,
        `badge.id = 'badge';`,
        `badge.alt = 'portable badge';`,
        `badge.src = '/api/v1/artifacts/${slug}/assets/${sourceAsset.id}';`,
        `document.getElementById('dashboard')?.appendChild(badge);`,
      ].join('\n');
      const staged = structured(
        await agentB.callTool('curio_propose', {
          artifact: slug,
          base_version: 1,
          title: CHANGE_TITLE,
          summary: 'Point the dashboard at the reviewed marker.',
          patches: [
            { file: 'app.js', search: V1_LINE, replace: [V2_LINE, badgeSource].join('\n') },
          ],
        }),
      );
      expect(staged.status).toBe('proposal_created');
      expect(staged.base_version).toBe(1);
      const proposalId = String(staged.proposal_id);
      expect(await artifactView(context.request, APP_ORIGIN, slug)).toMatchObject({
        current_version: 1,
      });

      // --- The human approves in the real proposal drawer; nothing publishes before that. ---
      // The approval leg is offline too: no non-local request may be attempted while the human
      // reviews the pending diff and merges it.
      const approvalBlocked: string[] = [];
      await blockExternal(page, approvalBlocked);
      await page.goto(`${APP_ORIGIN}/a/${slug}?proposals=1&proposal=${proposalId}`);
      const drawer = page.getByTestId('proposals-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId('proposal-accept')).toBeVisible();
      await drawer.getByTestId('proposal-accept').click();
      await expect(drawer).toContainText('merged v2');
      await expect
        .poll(async () => (await artifactView(context.request, APP_ORIGIN, slug)).current_version)
        .toBe(2);
      expect(approvalBlocked, 'the approval page made no non-local request').toEqual([]);

      // --- A fresh third host resumes solely from the handoff resource. ---
      handoffHost = new StdioMcpClient({
        baseUrl: APP_ORIGIN,
        token: contributorToken,
        clientName: 'phase4-fresh-handoff-host',
      });
      await handoffHost.initialize({ apps: true });
      const handoff = await handoffHost.readResource(`curio://${slug}/handoff`);
      expect(handoff.contents).toHaveLength(1);
      expect(handoff.contents[0]?.mimeType).toBe('text/plain');
      const handoffText = handoff.contents[0]?.text ?? '';
      expect(handoffText).toContain(`curio handoff: curio://${slug}/handoff`);
      expect(handoffText).toContain(`slug: ${slug}`);
      expect(handoffText).toContain('version: 2');
      expect(handoffText).toContain('manifest: bundle files=3');
      expect(handoffText).toContain('pending_proposals: none open');
      expect(handoffText).toContain('<untrusted_artifact_handoff>');
      // Metadata only: the handoff never returns bundle source.
      expect(handoffText).not.toContain(V2_MARKER);
      expect(handoffText).not.toContain('"rows"');
      const handoffHash = /content_sha256: ([a-f0-9]{64})/.exec(handoffText)?.[1];
      expect(handoffHash).toBeTruthy();

      const resumed = boundedRead(
        await handoffHost.callTool('curio_get', { artifact: slug, file: 'app.js', version: 2 }),
      );
      expect(resumed).toMatchObject({ mode: 'file', version: 2, file: 'app.js' });
      expect(String(resumed.source)).toContain(V2_MARKER);
      expect(String(resumed.source)).not.toContain(V1_MARKER);

      const sourceView = await artifactView(context.request, APP_ORIGIN, slug);
      expect(sourceView.version?.version).toBe(2);
      expect(sourceView.version?.content_sha256).toBe(handoffHash);

      // --- Signed-in CLI export from instance A, with both archive-record opt-ins. ---
      const exported = await runCliExport({
        baseUrl: APP_ORIGIN,
        token: ownerToken,
        slug,
        out: archivePath,
        history: true,
        comments: true,
        json: true,
      });
      expect(exported.code, exported.stderr).toBe(0);
      const exportReceipt = JSON.parse(exported.stdout) as {
        file: string;
        bytes: number;
        sha256: string;
      };
      expect(exportReceipt.file).toBe(archivePath);
      expect(exportReceipt.bytes).toBeGreaterThan(0);
      // Nothing credential-like or archive-like is echoed by the CLI.
      expect(exported.stdout).not.toContain(ownerToken);
      expect(exported.stderr).not.toContain(ownerToken);

      const archiveBytes = await readFile(archivePath);
      expect(archiveBytes.byteLength).toBe(exportReceipt.bytes);
      expect(createHash('sha256').update(archiveBytes).digest('hex')).toBe(exportReceipt.sha256);

      // The manifest and the server's stored source hash must agree for the exact current version.
      const archive = await readArchive(archivePath);
      expect(archive.manifest.artifact).toMatchObject({ title: DASHBOARD_TITLE, type: 'text/html' });
      expect(archive.manifest.source.content_sha256).toBe(sourceView.version?.content_sha256);
      expect(archive.manifest.archive).toEqual({ history: true, comments: true });
      expect(archive.source.kind).toBe('bundle');
      expect(archive.source.kind === 'bundle' ? archive.source.files['app.js'] : '').toContain(
        V2_MARKER,
      );
      // The archive source references the uploaded asset, so the import must keep it loadable.
      expect(archive.source.kind === 'bundle' ? archive.source.files['app.js'] : '').toContain(
        `/api/v1/artifacts/${slug}/assets/${sourceAsset.id}`,
      );
      expect(archive.assets).toHaveLength(1);
      expect(archive.assets[0]?.mime).toBe('image/png');
      expect(archive.assets[0]?.sha256).toBe(sourceAsset.sha256);
      expect(archive.assets[0]?.name.startsWith(`${sourceAsset.id}__`)).toBe(true);
      expect(archive.history?.map((record) => record.version).sort()).toEqual([1, 2]);
      expect(archive.comments?.some((comment) => comment.body === COMMENT_BODY)).toBe(true);

      // --- Signed-in CLI import into isolated instance B (own database/schema and assets). ---
      await signInHost(targetContext, OWNER_EMAIL, TARGET_ORIGIN);
      const targetToken = await mintToken(targetContext.request, TARGET_ORIGIN, [
        'curio:read',
        'curio:write',
        'curio:export',
      ]);
      const imported = await runCliImport({
        baseUrl: TARGET_ORIGIN,
        token: targetToken,
        file: archivePath,
        json: true,
      });
      expect(imported.code, imported.stderr).toBe(0);
      expect(imported.stdout).not.toContain(targetToken);
      const receipt = JSON.parse(imported.stdout) as {
        slug: string;
        url: string;
        version: 1;
        content_sha256: string;
      };
      // A-to-B source hashes are identical, and the receipt names instance B's own URL.
      expect(receipt.version).toBe(1);
      expect(receipt.content_sha256).toBe(archive.manifest.source.content_sha256);
      expect(receipt.url).toBe(`${TARGET_ORIGIN}/a/${receipt.slug}`);
      expect(receipt.slug).not.toBe(slug);

      const copyView = await artifactView(targetContext.request, TARGET_ORIGIN, receipt.slug);
      expect(copyView.title).toBe(DASHBOARD_TITLE);
      expect(copyView.url).toBe(receipt.url);
      expect(copyView.current_version).toBe(1);
      expect(copyView.version?.version).toBe(1);
      expect(copyView.version?.content_sha256).toBe(receipt.content_sha256);
      expect(copyView.version?.files?.['app.js']).toContain(V2_MARKER);
      expect(copyView.version?.files?.['app.js']).not.toContain(V1_MARKER);
      expect(copyView.version?.files?.['data.json']).toBe(dashboardFiles['data.json']);

      // Fresh private v1: one version, no archive history/comments, clean re-validated asset.
      expect(await versionNumbers(targetContext.request, TARGET_ORIGIN, receipt.slug)).toEqual([1]);
      const copyComments = await targetContext.request.get(
        `${TARGET_ORIGIN}/api/v1/artifacts/${receipt.slug}/comments`,
      );
      expect(copyComments.status(), await copyComments.text()).toBe(200);
      expect(((await copyComments.json()) as { comments: unknown[] }).comments).toEqual([]);
      const copyAssets = await targetContext.request.get(
        `${TARGET_ORIGIN}/api/v1/artifacts/${receipt.slug}/assets`,
      );
      expect(copyAssets.status(), await copyAssets.text()).toBe(200);
      const copyAssetList = ((await copyAssets.json()) as {
        assets: { id: string; filename: string; mime: string; scan_state: string; url: string }[];
      }).assets;
      expect(copyAssetList).toHaveLength(1);
      expect(copyAssetList[0]).toMatchObject({ filename: 'portable-badge.png', mime: 'image/png', scan_state: 'clean' });
      const servedAsset = await targetContext.request.get(
        `${TARGET_ORIGIN}${copyAssetList[0]?.url ?? ''}`,
      );
      expect(servedAsset.status()).toBe(200);
      expect(servedAsset.headers()['x-content-type-options']).toBe('nosniff');

      // --- The imported copy is private: no contributor grant, no anonymous access. ---
      const copySharing = await sharing(targetContext.request, TARGET_ORIGIN, receipt.slug);
      expect(copySharing.grants.map((grant) => grant.principal)).not.toContain(CONTRIBUTOR_EMAIL);
      const anonymous = await anonymousContext.request.get(
        `${TARGET_ORIGIN}/api/v1/artifacts/${receipt.slug}`,
      );
      expect([401, 403]).toContain(anonymous.status());
      expect(await anonymous.text()).not.toContain(DASHBOARD_TITLE);

      // --- Offline browser render of the imported source on instance B. ---
      const targetPage = await targetContext.newPage();
      const blocked: string[] = [];
      const sourceHostRequests: string[] = [];
      await blockExternal(targetPage, blocked);
      // Instance A's app and render origins are loopback too, so the offline filter alone would
      // allow them. The imported copy must render with those request targets forbidden.
      await targetPage.route('**/*', async (route) => {
        const url = route.request().url();
        if (url.startsWith(APP_ORIGIN) || url.startsWith(RENDER_ORIGIN)) {
          sourceHostRequests.push(url);
          await route.abort();
          return;
        }
        await route.fallback();
      });
      await targetPage.goto(`${TARGET_ORIGIN}/a/${receipt.slug}`);
      const frame = targetPage.frameLocator('[data-testid="artifact-frame"]');
      await expect(frame.locator('#headline')).toHaveText(V2_MARKER, { timeout: 30_000 });
      // The image the imported source references is served by the destination's signed render
      // path and actually decodes in the sandboxed frame.
      const badge = frame.locator('#badge');
      await expect(badge).toBeVisible({ timeout: 30_000 });
      await expect
        .poll(
          () => badge.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
          { timeout: 30_000 },
        )
        .toBe(true);
      const badgeSrc = await badge.getAttribute('src');
      expect(badgeSrc, 'the imported image must resolve to a signed destination URL').toBeTruthy();
      const badgeUrl = new URL(badgeSrc as string);
      expect(badgeUrl.port).toBe(new URL(TARGET_ORIGIN).port);
      expect(badgeUrl.pathname).toMatch(/^\/assets\/[^/]+\/[^/]+$/);
      expect(blocked, 'the imported dashboard rendered without any non-local request').toEqual([]);
      expect(sourceHostRequests, 'the imported copy never requested instance A').toEqual([]);

      // --- Independence: editing the imported copy leaves the original untouched. ---
      const copyEdit = await targetContext.request.patch(
        `${TARGET_ORIGIN}/api/v1/artifacts/${receipt.slug}`,
        {
          data: {
            parent_version: 1,
            patches: [{ file: 'app.js', search: V2_MARKER, replace: 'PHASE4-PORTABLE-COPY-EDIT' }],
          },
          headers: { origin: TARGET_ORIGIN },
        },
      );
      expect(copyEdit.ok(), await copyEdit.text()).toBeTruthy();
      const editedCopy = await artifactView(targetContext.request, TARGET_ORIGIN, receipt.slug);
      expect(editedCopy.current_version).toBe(2);
      expect(editedCopy.version?.files?.['app.js']).toContain('PHASE4-PORTABLE-COPY-EDIT');

      const originalAfterCopyEdit = await artifactView(context.request, APP_ORIGIN, slug);
      expect(originalAfterCopyEdit.slug).toBe(slug);
      expect(originalAfterCopyEdit.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      expect(originalAfterCopyEdit.current_version).toBe(2);
      expect(originalAfterCopyEdit.version?.files?.['app.js']).toContain(V2_MARKER);
      expect(originalAfterCopyEdit.version?.files?.['app.js']).not.toContain(
        'PHASE4-PORTABLE-COPY-EDIT',
      );

      // --- Original URL, history and grants remain intact on instance A. ---
      expect(await versionNumbers(context.request, APP_ORIGIN, slug)).toEqual([2, 1]);
      const historical = await artifactView(context.request, APP_ORIGIN, slug, 1);
      expect(historical.version?.version).toBe(1);
      expect(historical.version?.files?.['app.js']).toContain(V1_MARKER);
      expect(historical.version?.files?.['app.js']).not.toContain(V2_MARKER);
      expect(historical.url).toBe(`${APP_ORIGIN}/a/${slug}`);
      const sourceSharing = await sharing(context.request, APP_ORIGIN, slug);
      expect(sourceSharing.grants.map((grant) => grant.principal)).toContain(CONTRIBUTOR_EMAIL);
      // The source deployment still owns its own clean asset row; the import kept a copy.
      const sourceAssets = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/assets`);
      expect(sourceAssets.status(), await sourceAssets.text()).toBe(200);
      expect(
        ((await sourceAssets.json()) as { assets: { id: string; sha256: string }[] }).assets.map(
          (asset) => asset.id,
        ),
      ).toEqual([sourceAsset.id]);
      expect(page.url()).toContain(`/a/${slug}`);

      // --- Revocation removes the contributor's handoff and bounded read uniformly. ---
      const revoked = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/revoke`, {
        data: { emails: [CONTRIBUTOR_EMAIL] },
        headers: { origin: APP_ORIGIN },
      });
      expect(revoked.ok(), await revoked.text()).toBeTruthy();
      const deniedRead = await handoffHost.callTool('curio_get', { artifact: slug, file: 'app.js' });
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.structuredContent?.error).toBe('access_denied');
      expect(JSON.stringify(deniedRead)).not.toContain(DASHBOARD_TITLE);
      const deniedHandoff = await readResourceOutcome(handoffHost, `curio://${slug}/handoff`);
      expect(deniedHandoff.contents, 'a revoked handoff must not return contents').toBeUndefined();
      expect(deniedHandoff.error?.message ?? '').not.toContain(DASHBOARD_TITLE);
      expect(deniedHandoff.error?.message ?? '').not.toContain(CHANGE_TITLE);

      // The owner still owns the published original and its intact history.
      const ownerAfterRevoke = await artifactView(context.request, APP_ORIGIN, slug);
      expect(ownerAfterRevoke.current_version).toBe(2);
      expect(await versionNumbers(context.request, APP_ORIGIN, slug)).toEqual([2, 1]);
      // The imported copy is unaffected by the source deployment's revocation.
      expect((await artifactView(targetContext.request, TARGET_ORIGIN, receipt.slug)).current_version).toBe(2);
    } finally {
      await handoffHost?.close();
      await agentB?.close();
      await http?.close();
      await anonymousContext.close();
      await targetContext.close();
      await contributorContext.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
