import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Gallery cards keep a picture of each app they have rendered, so later visits run nothing.
 * The awkward page below holds everything that redraws differently outside a real document.
 */
const AWKWARD = `<!doctype html><html class="theme"><head><style>
  :root { --brand: rgb(200, 30, 90); } html { font-size: 62.5%; }
  body { margin: 0; background: linear-gradient(rgb(10, 120, 60), rgb(10, 120, 60)); }
  html.theme .brand { background: var(--brand); } .box { position: absolute; width: 20rem; height: 20rem; }
  .fade { background: rgb(240, 200, 20); animation: fade .3s forwards; opacity: 0; } @keyframes fade { to { opacity: 1; } }
</style></head><body><!-- a -- comment --><p style="margin:0;height:300px"></p>
<div class="box brand" style="left:10rem;top:10rem" @click="x" :title="y"></div>
<div class="box fade" style="left:40rem;top:10rem"></div>
<canvas id="c" class="box" width="200" height="200" style="left:70rem;top:10rem"></canvas>
<script>const g = document.getElementById('c').getContext('2d'); g.fillStyle = 'rgb(20, 60, 220)'; g.fillRect(0, 0, 200, 190); g.fillStyle = 'white'; g.fillRect(0, 190, 200, 10);</script>
</body></html>`;

const card = (page: Page, slug: string) => page.getByTestId(`artifact-card-${slug}`).getByTestId('live-thumbnail');
const picture = (page: Page, slug: string) => card(page, slug).getByTestId('thumbnail-picture');

/** Saved picture count for one app, read straight from the browser's storage. */
const savedPictures = (page: Page): Promise<string[]> =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const open = indexedDB.open('curio-thumbnails', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('pictures');
        open.onsuccess = () => {
          const keys = open.result.transaction('pictures').objectStore('pictures').getAllKeys();
          keys.onsuccess = () => {
            open.result.close();
            resolve(keys.result.map(String));
          };
        };
      }),
  );
const waitSaved = (page: Page, slug: string) =>
  expect.poll(async () => (await savedPictures(page)).filter((key) => key.includes(slug)).length, { timeout: 15_000 }).toBe(1);

/** Colours at four places of the 1280px-wide page, read from a screenshot of its card. */
const colourAt = (page: Page, png: Buffer): Promise<number[][]> =>
  page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const g = canvas.getContext('2d')!;
    g.drawImage(image, 0, 0);
    const scale = image.naturalWidth / 1280;
    return [[200, 200], [500, 200], [800, 200], [1200, 560]].map(([x, y]) => [...g.getImageData(x! * scale, y! * scale, 1, 1).data.slice(0, 3)]);
  }, png.toString('base64'));

async function publish(context: BrowserContext, title: string, content: string, type = 'text/html'): Promise<string> {
  return (await createArtifact(context.request, { title, type, content })).slug;
}

for (const [mode, origin] of [
  ['a separate render host', APP_ORIGIN],
  ['a single host', APP_ORIGIN.replace(/\d+$/, (port) => String(Number(port) + 3))],
] as const) {
  test(`a second visit paints the saved picture and runs no app (${mode})`, async ({ context }) => {
    const login = await context.request.post(`${origin}/auth/local-login`, { headers: { origin }, data: { email: 'pictures@example.com' } });
    expect(login.ok()).toBe(true);
    const created = await context.request.post(`${origin}/api/v1/artifacts`, {
      headers: { origin },
      data: { title: 'Awkward page', type: 'text/html', content: AWKWARD },
    });
    const { slug } = (await created.json()) as { slug: string };

    const page = await context.newPage();
    await page.goto(`${origin}/`);
    await expect(card(page, slug).locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
    await waitSaved(page, slug);
    const live = await colourAt(page, await card(page, slug).screenshot());

    const appRequests: string[] = [];
    page.on('request', (request) => {
      if (/\/(?:r|vendor)\/|srcdoc-host/.test(new URL(request.url()).pathname)) appRequests.push(request.url());
    });
    await page.goto(`${origin}/`);
    await expect(picture(page, slug)).toBeVisible();
    await expect(card(page, slug).locator('iframe')).toHaveCount(0);
    expect(appRequests).toEqual([]);

    const saved = await colourAt(page, await card(page, slug).screenshot());
    const expected = [[200, 30, 90], [240, 200, 20], [20, 60, 220], [10, 120, 60]];
    for (const [name, colours] of [['live', live], ['saved', saved]] as const) {
      colours.forEach((colour, index) =>
        colour.forEach((channel, c) => expect(Math.abs(channel - expected[index]![c]!), `${name} point ${index}: ${colour.join()}`).toBeLessThan(12)),
      );
    }
  });
}

test('a page that cannot be pictured faithfully stays live, and a new version is rendered again', async ({ context, page }) => {
  await signIn(context, 'pictures-live@example.com');
  const embed = await publish(context, 'Has a video', '<!doctype html><h1>Video</h1><video width="200" height="100"></video>');
  const plain = await publish(context, 'Plain', '<!doctype html><body style="background:#1d4ed8"><h1 style="color:white">One</h1></body>');
  await page.goto('/');
  await waitSaved(page, plain);
  await page.waitForTimeout(500);
  expect((await savedPictures(page)).some((key) => key.includes(embed))).toBe(false);

  const updated = await context.request.put(`${APP_ORIGIN}/api/v1/artifacts/${plain}`, {
    data: { content: '<!doctype html><body style="background:#b91c1c"><h1 style="color:white">Two</h1></body>', parent_version: 1 },
  });
  expect(updated.ok(), await updated.text()).toBe(true);
  await page.goto('/');
  await expect(card(page, embed).locator('iframe')).toHaveCount(1);
  // The old picture holds the place, then gives way to the running new version.
  await expect(picture(page, plain)).toBeVisible();
  await expect(card(page, plain).locator('iframe')).toHaveCount(1);
  await expect(picture(page, plain)).toHaveCount(0);
  await page.goto('/');
  await expect(picture(page, plain)).toBeVisible();
  await expect(card(page, plain).locator('iframe')).toHaveCount(0);
});

test('pictures are erased on sign-out and never kept for another account', async ({ context, page }) => {
  await signIn(context, 'pictures-first@example.com');
  const slug = await publish(context, 'Private', '<!doctype html><body style="background:#1d4ed8"><h1 style="color:white">Private</h1></body>');
  await page.goto('/');
  await waitSaved(page, slug);

  await context.clearCookies();
  await signIn(context, 'pictures-second@example.com');
  await page.goto('/');
  await expect.poll(() => savedPictures(page)).toEqual([]);

  const own = await publish(context, 'Mine', '<!doctype html><body style="background:#1d4ed8"><h1 style="color:white">Mine</h1></body>');
  await page.goto('/');
  await waitSaved(page, own);
  await context.clearCookies();
  await page.goto('/');
  await expect.poll(() => savedPictures(page)).toEqual([]);
});

test('returning to the gallery shows the last list before the server answers', async ({ context, page }) => {
  await signIn(context, 'pictures-back@example.com');
  const slug = await publish(context, 'Back again', '# Back', 'text/markdown');
  await page.goto('/');
  await page.getByTestId(`artifact-card-${slug}`).locator('.filecard-link').first().click();
  await expect(page).toHaveURL(new RegExp(`/a/${slug}`));
  // The gallery must really be gone, or going back would not load it again.
  await expect(page.getByTestId('library-grid')).toHaveCount(0);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/v1/artifacts?**', async (route) => { await held; await route.continue(); });
  await page.mouse.move(0, 0); // Off the card, so its hover lift is not mistaken for a shift.
  await page.goBack();
  await expect(card(page, slug)).toContainText('Back');
  // The refreshed answer must not move what is already on screen.
  const before = await card(page, slug).boundingBox();
  const refreshed = page.waitForResponse((response) => response.url().includes('/api/v1/artifacts?'));
  release();
  await refreshed;
  await page.waitForTimeout(300);
  expect(await card(page, slug).boundingBox()).toEqual(before);
});
