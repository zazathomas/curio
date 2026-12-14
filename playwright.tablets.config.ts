import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

/** Independent of the Chromium-only CDP gesture tests. Run with pnpm test:tablets. */
const profiles = ['iPad Mini', 'iPad Pro 11', 'Galaxy Tab S9'].flatMap((name) => [name, `${name} landscape`]);

export default defineConfig({
  ...base,
  testMatch: /\.tablet\.ts$/,
  projects: [
    ...profiles.map((name) => ({ name, use: { ...devices[name]!, browserName: devices[name]!.defaultBrowserType } })),
    ...[{ width: 800, height: 1280 }, { width: 1280, height: 800 }].map((viewport) => ({
      name: `Android ${viewport.width}x${viewport.height}`,
      use: { ...devices['Galaxy Tab S9']!, browserName: 'chromium' as const, viewport },
    })),
  ],
});
