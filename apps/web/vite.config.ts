import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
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

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
      '/mcp': 'http://127.0.0.1:3000',
      '/healthz': 'http://127.0.0.1:3000',
    },
  },
});
