import { fileURLToPath } from 'node:url';
import { defineConfig, type Rollup } from 'vite';
import react from '@vitejs/plugin-react';
import { skillDownloads } from './skillDownloads';
import tailwindcss from '@tailwindcss/vite';

/**
 * Paths under the proxied `/auth` prefix that are React routes rather than API endpoints
 * (UI-2). The sign-in page must load on a direct dev-server visit and on `303` redirects
 * from the server, so it is served from Vite instead of being proxied.
 */
const SPA_AUTH_PATHS = new Set(['/auth/signin', '/auth/signin/']);

/** Resolve the pathname of a proxied request, ignoring any query string. */
function pathnameOf(requestUrl: string | undefined): string {
  return new URL(requestUrl ?? '/', 'http://vite.local').pathname;
}

interface VendorChunkGroup {
  /** Chunk file name; Vite appends the content hash. */
  name: string;
  /**
   * Package names. A pattern ending in `/` (scope) or `-` (family) is a prefix match; anything
   * else must equal the package name exactly, so `react` never captures `react-dom`.
   */
  packages: readonly string[];
  /** Packages that would otherwise match `packages` but belong to another load phase. */
  exclude?: readonly string[];
}

/**
 * Third-party code is pinned into named vendor chunks so the entry stays limited to the app
 * shell and framework code caches independently from app code.
 *
 * A chunk is only as lazy as its most eager importer, so a package is pinned only when every
 * consumer loads in the same phase. `yjs` for example is reached only from the lazy co-editing
 * editors and gets its own chunk instead of joining TipTap, which every artifact view loads.
 *
 * Mermaid and Excalidraw ship pre-split bundles whose own `import()` boundaries (diagram
 * definitions, locales, workers) Rollup would collapse if the package were pinned wholesale, so
 * only Mermaid's always-loaded dependencies are listed and Excalidraw is left to Rollup's default
 * splitting. First matching group wins.
 */
const VENDOR_CHUNKS: readonly VendorChunkGroup[] = [
  {
    name: 'vendor-react',
    // `use-sync-external-store` is shared by TipTap and Excalidraw, so it lives with React
    // rather than being inlined into whichever editor chunk claimed it first.
    packages: ['react', 'react-dom', 'react-router', 'react-router-dom', 'scheduler', 'use-sync-external-store'],
  },
  {
    name: 'vendor-yjs',
    packages: ['yjs', 'y-protocols', 'lib0', '@tiptap/y-tiptap', '@tiptap/extension-collaboration', '@tiptap/extension-collaboration-caret'],
  },
  {
    // Purely lazy editor dependency: read-only views never import `@tiptap/*`, so this chunk
    // only downloads when a user enters Markdown editing mode.
    name: 'vendor-tiptap',
    packages: ['@tiptap/react', '@tiptap/core', '@tiptap/pm', 'prosemirror-', 'orderedmap', 'rope-sequence', 'w3c-keyname'],
  },
  {
    name: 'vendor-radix',
    // Dialog and dropdown-menu primitives used by the app shell and route chunks, plus their
    // shared floating-ui / react-remove-scroll / aria-hidden / tslib closure.
    packages: ['@radix-ui/', '@floating-ui/', 'react-remove-scroll', 'react-remove-scroll-bar', 'aria-hidden', 'use-sidecar', 'tslib'],
    // Excalidraw-only widgets: keep them on the whiteboard's lazy path.
    exclude: ['@radix-ui/react-popover', '@radix-ui/react-tabs'],
  },
  // Not imported by the SPA today; pinned so it could never land in a route chunk.
  { name: 'vendor-tanstack-table', packages: ['@tanstack/react-table', '@tanstack/table-core'] },
  {
    // Loaded together with `mermaid.core`; the diagram engines (cytoscape, the langium
    // parser, venn) stay unpinned so they keep loading per diagram type.
    name: 'vendor-mermaid',
    packages: ['d3-shape', 'd3-selection', 'd3-path', 'dagre-d3-es', 'lodash-es', 'khroma', 'dayjs', 'es-toolkit', '@iconify/utils', 'stylis', 'fastdom', 'ts-dedent'],
  },
  { name: 'vendor-katex', packages: ['katex'] },
  { name: 'vendor-highlight', packages: ['highlight.js'] },
  { name: 'vendor-dompurify', packages: ['dompurify'] },
];

function matchesPackage(pkg: string, pattern: string): boolean {
  return pattern.endsWith('/') || pattern.endsWith('-') ? pkg.startsWith(pattern) : pkg === pattern;
}

/** The package a module id belongs to, or `null` for app source and virtual modules. */
function packageOf(modulePath: string): string | null {
  // pnpm real paths are `node_modules/.pnpm/<name>@<version>/node_modules/<name>/…`, so the
  // *last* `node_modules/` segment names the package that actually owns the file.
  const match = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//g;
  let pkg: string | null = null;
  for (const found of modulePath.matchAll(match)) pkg = found[1] ?? null;
  return pkg;
}

const manualChunks: Rollup.GetManualChunk = (id) => {
  const modulePath = id.replaceAll('\\', '/').replace(/\?.*$/, '');
  // Stylesheets stay under Vite's CSS handling so `import('katex/dist/katex.min.css')` and the
  // Excalidraw stylesheet keep being emitted exactly as before.
  if (!/\.[cm]?js$/.test(modulePath)) return undefined;
  const pkg = packageOf(modulePath);
  if (!pkg) return undefined;
  for (const group of VENDOR_CHUNKS) {
    if (group.exclude?.some((pattern) => matchesPackage(pkg, pattern))) continue;
    if (group.packages.some((pattern) => matchesPackage(pkg, pattern))) return group.name;
  }
  return undefined;
};

export default defineConfig({
  plugins: [react(), tailwindcss(), skillDownloads()],
  resolve: {
    alias: [
      // Bundle @curio/shared from source so the web build never needs a prior shared build.
      { find: /^@curio\/shared$/, replacement: fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)) },
      { find: /^@curio\/shared\/(.*)$/, replacement: fileURLToPath(new URL('../../packages/shared/src', import.meta.url)) + '/$1.ts' },
    ],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // Largest on-demand chunk is Excalidraw's prebuilt `subset-shared.chunk` (~1.8 MB), followed
    // by highlight.js with every language (~1 MB); both are third-party and only fetched when the
    // whiteboard / a code block first renders. The entry and every app route chunk stay far below.
    chunkSizeWarningLimit: 2_000,
    rollupOptions: {
      output: { manualChunks },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3000',
      '/auth': {
        target: 'http://127.0.0.1:3000',
        // The sign-in page is a React route: on a direct dev-server load, serve Vite's
        // index.html (with HMR) rather than forwarding to the API's JSON 404. Every other
        // /auth/* request (config, verify, magic-link, oidc, logout) is still proxied.
        bypass: (request) => (SPA_AUTH_PATHS.has(pathnameOf(request.url)) ? '/index.html' : undefined),
      },
      '/vendor': 'http://127.0.0.1:3000',
      '/sandbox': 'http://127.0.0.1:3000',
      '/r': 'http://127.0.0.1:3000',
      '/assets': 'http://127.0.0.1:3000',
      '/ws': {
        target: 'ws://127.0.0.1:3000',
        ws: true,
      },
      '/mcp': 'http://127.0.0.1:3000',
      '/healthz': 'http://127.0.0.1:3000',
    },
  },
});
