/**
 * Browsers keep `/vendor/*` for a year and pages pin each file's hash (RD-4). If an upgrade changed
 * a library without changing its URL, every returning visitor's cached copy would be blocked and all
 * React artifacts would stop rendering. The URL must therefore change with the bytes.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { VENDOR_IMPORT_MAP } from '@curio/shared';
import { buildReactDocument, loadVendorManifest, parseVendorRequest, versionedVendorPath } from '../src/services/render.js';
import { createHarness, type Harness } from './helpers.js';

const sriOf = (text: string | Uint8Array) => `sha384-${createHash('sha384').update(text).digest('base64')}`;
const manifestOf = (text: string) => ({
  files: { 'react-stack.js': { path: '/vendor/react-stack.js', sri: sriOf(text), bytes: text.length } },
});

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function shellImportMap(): { imports: Record<string, string>; integrity: Record<string, string> } {
  const html = buildReactDocument({ title: 't', capabilities: [], assetBase: '', appUrl: '/app.js', cdnAllowlist: [] });
  return JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(html)![1]!);
}

describe('vendored library URLs across upgrades', () => {
  it('gives changed bytes a new URL and unchanged bytes the same one', () => {
    const before = versionedVendorPath('/vendor/react-stack.js', manifestOf('release one'));
    expect(before).toMatch(/^\/vendor\/[0-9a-f]{16}\/react-stack\.js$/);
    expect(versionedVendorPath('/vendor/react-stack.js', manifestOf('release one'))).toBe(before);
    expect(versionedVendorPath('/vendor/react-stack.js', manifestOf('release two'))).not.toBe(before);
    expect(versionedVendorPath('/vendor/react-stack.js', null)).toBe('/vendor/react-stack.js');
    expect(parseVendorRequest(before, manifestOf('release two')).version).toBe('other');
  });

  it('serves every library the page names, with the pinned bytes, cacheable for a year', async () => {
    harness = await createHarness();
    const { imports, integrity } = shellImportMap();
    for (const [specifier, vendorPath] of Object.entries(VENDOR_IMPORT_MAP)) {
      const url = imports[specifier]!;
      expect(url, specifier).toMatch(/^\/vendor\/[0-9a-f]{16}\//);
      // A page importing the plain path must share the same module (one React instance).
      expect(imports[vendorPath], vendorPath).toBe(url);
      const res = await harness.app.request(url);
      expect(res.status, url).toBe(200);
      expect(res.headers.get('cache-control'), url).toContain('immutable');
      expect(res.headers.get('access-control-allow-origin'), url).toBe('*');
      expect(sriOf(new Uint8Array(await res.arrayBuffer())), url).toBe(integrity[url]);
    }
  });

  it('never lets a hash-less or foreign-hash URL be cached as permanent', async () => {
    harness = await createHarness();
    const plain = await harness.app.request('/vendor/react-stack.js');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('cache-control')).toBe('public, max-age=3600');

    const foreign = await harness.app.request('/vendor/0123456789abcdef/react-stack.js');
    expect(foreign.status).toBe(404);
    expect(foreign.headers.get('cache-control')).toBe('no-store');

    const current = versionedVendorPath('/vendor/react-stack.js', loadVendorManifest());
    const hash = current.split('/')[2]!;
    for (const file of ['..%2f..%2fpackage.json', 'manifest.json']) {
      expect((await harness.app.request(`/vendor/${hash}/${file}`)).status, file).toBe(404);
    }
  });
});
