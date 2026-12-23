/**
 * Vendored library bundle builder (RD-4).
 *
 * Produces `apps/server/vendor/` with pinned ESM builds of the libraries artifacts may
 * import, a `manifest.json` (paths + SRI sha384 hashes + import map), and the Tailwind
 * browser runtime. Artifacts then work with zero external network access.
 */

import { build, type Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = path.join(root, 'apps/server/vendor');

interface VendorLib {
  /** Bare specifier exposed through the import map. */
  spec: string;
  /** Output file name under /vendor/. */
  file: string;
  /** Specifiers kept external so the import map resolves them at runtime. */
  external?: string[];
  /** Whether to re-export a default binding. */
  defaultExport?: boolean;
  /** Convenience alias specifiers mapping to the same file. */
  aliases?: string[];
  /** Extra export statements appended to the generated entry module. */
  extraExports?: string[];
  /** Write this source verbatim instead of bundling (relative re-exports within /vendor). */
  rawContents?: string;
  /** When `rawContents` is set, bundle it instead of copying verbatim. */
  bundleRaw?: boolean;
  /** Local TSX/TS entry file (relative to repo root) to bundle as a vendored module. */
  entryFile?: string;
}

const RUNTIME_DEPS = ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'];

/**
 * React, ReactDOM and the JSX runtime ship as ONE module (`react-stack.js`) and every React
 * specifier in the import map points at it. A single instance is required for hooks, refs
 * and portals to work, and it avoids esbuild's dynamic-require shim for CJS boundaries.
 */
const nodeRequire = createRequire(import.meta.url);
const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * React's CJS entry has no static named exports, so `export * from 'react'` yields nothing
 * usable in an ES module. Enumerate the real public API at build time and emit explicit
 * re-exports — this also dedupes names shared with ReactDOM (e.g. `version`).
 */
function reactStackEntry(): string {
  const reactApi = Object.keys(nodeRequire('react') as Record<string, unknown>).filter((name) => IDENT.test(name));
  const reactDomApi = Object.keys(nodeRequire('react-dom') as Record<string, unknown>).filter(
    (name) => IDENT.test(name) && name !== 'default' && !reactApi.includes(name),
  );
  const jsxApi = Object.keys(nodeRequire('react/jsx-runtime') as Record<string, unknown>).filter(
    (name) => IDENT.test(name) && name !== 'default' && !reactApi.includes(name),
  );
  const jsxDevApi = Object.keys(nodeRequire('react/jsx-dev-runtime') as Record<string, unknown>).filter(
    (name) => IDENT.test(name) && name !== 'default' && !reactApi.includes(name) && !jsxApi.includes(name),
  );
  const lines = [
    "import __ReactDefault from 'react';",
    "import * as __ReactNS from 'react';",
    "import * as __ReactDOMNS from 'react-dom';",
    "import { createRoot, hydrateRoot } from 'react-dom/client';",
    "import * as __JsxNS from 'react/jsx-runtime';",
    "import * as __JsxDevNS from 'react/jsx-dev-runtime';",
    'export default __ReactDefault;',
  ];
  for (const name of reactApi) lines.push(`export const ${name} = __ReactNS.${name};`);
  for (const name of reactDomApi) lines.push(`export const ${name} = __ReactDOMNS.${name};`);
  for (const name of jsxApi) lines.push(`export const ${name} = __JsxNS.${name};`);
  for (const name of jsxDevApi) lines.push(`export const ${name} = __JsxDevNS.${name};`);
  lines.push('export { createRoot, hydrateRoot };');
  return lines.join('\n');
}

/**
 * lucide 1.0 dropped brand icons (Github, Linkedin, ...). A single missing named import stops a
 * whole artifact from loading, so every export that disappeared is re-exported from the last 0.x.
 */
function removedLucideIcons(): string {
  const current = new Set(Object.keys(nodeRequire('lucide-react') as Record<string, unknown>));
  const removed = Object.keys(nodeRequire('lucide-react-legacy') as Record<string, unknown>)
    .filter((name) => IDENT.test(name) && name !== 'default' && !current.has(name));
  return removed.length > 0 ? `export { ${removed.join(', ')} } from "lucide-react-legacy";` : '';
}

const LIBS: VendorLib[] = [
  {
    spec: 'react',
    file: 'react-stack.js',
    rawContents: reactStackEntry(),
    bundleRaw: true,
    aliases: ['react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
  },
  {
    spec: 'lucide-react',
    file: 'lucide-react.js',
    external: ['react', 'react/jsx-runtime'],
    extraExports: [removedLucideIcons()],
  },
  {
    spec: 'recharts',
    file: 'recharts.js',
    external: [...RUNTIME_DEPS],
  },
  { spec: 'chart.js', file: 'chart.js.js' },
  { spec: 'd3', file: 'd3.js' },
  { spec: 'mermaid', file: 'mermaid.js', defaultExport: true },
  { spec: 'katex', file: 'katex.js', defaultExport: true },
  {
    spec: 'highlight.js',
    file: 'highlight.js.js',
    defaultExport: true,
    aliases: ['highlight.js/lib/common'],
  },
  // High-value React artifact libraries & built-in @curio/ui kit (offline vendored).
  {
    spec: '@curio/ui',
    file: 'curio-ui.js',
    entryFile: 'scripts/curio-ui-entry.tsx',
    external: [...RUNTIME_DEPS],
  },
  {
    spec: '@tanstack/react-table',
    file: 'tanstack-react-table.js',
    external: [...RUNTIME_DEPS],
  },
  {
    spec: 'marked',
    file: 'marked.js',
    extraExports: ['export { marked as default } from "marked";'],
  },
  {
    spec: 'dompurify',
    file: 'dompurify.js',
    defaultExport: true,
  },
  {
    spec: '@xyflow/react',
    file: 'xyflow-react.js',
    external: [...RUNTIME_DEPS],
    aliases: ['reactflow'],
  },
  {
    spec: 'clsx',
    file: 'clsx.js',
    defaultExport: true,
  },
  {
    spec: 'tailwind-merge',
    file: 'tailwind-merge.js',
  },
  {
    spec: 'date-fns',
    file: 'date-fns.js',
  },
  {
    spec: 'papaparse',
    file: 'papaparse.js',
    defaultExport: true,
  },
  {
    spec: 'motion/react',
    file: 'motion-react.js',
    external: [...RUNTIME_DEPS],
    aliases: ['framer-motion', 'motion'],
  },
  {
    spec: '@xyflow/react/dist/style.css',
    file: 'noop-css.js',
    rawContents: 'export {};',
    aliases: ['reactflow/dist/style.css'],
  },
];

const TAILWIND_SOURCE = '@tailwindcss/browser/dist/index.global.js';
const TAILWIND_FILE = 'tailwind-browser.js';

function entrySource(lib: VendorLib): string {
  const lines = [`export * from ${JSON.stringify(lib.spec)};`];
  if (lib.defaultExport) {
    lines.push(`import __default from ${JSON.stringify(lib.spec)};`);
    lines.push('export default __default;');
  }
  for (const statement of lib.extraExports ?? []) lines.push(statement);
  return lines.join('\n');
}

async function bundleLib(lib: VendorLib): Promise<void> {
  const outfile = path.join(outDir, lib.file);
  if (lib.entryFile !== undefined) {
    await build({
      entryPoints: [path.join(root, lib.entryFile)],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      jsx: 'automatic',
      outfile,
      external: lib.external ?? [],
      plugins: (lib.external ?? []).length > 0 ? [reactGlobalPlugin()] : [],
      minify: true,
      legalComments: 'none',
      logLevel: 'warning',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    return;
  }
  if (lib.rawContents !== undefined && lib.bundleRaw !== true) {
    await writeFile(outfile, `${lib.rawContents}\n`, 'utf8');
    return;
  }
  if (lib.rawContents !== undefined && lib.bundleRaw === true) {
    await build({
      stdin: { contents: lib.rawContents, resolveDir: root, loader: 'js', sourcefile: `curio-vendor-${lib.spec}.js` },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      outfile,
      minify: true,
      legalComments: 'none',
      logLevel: 'warning',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    return;
  }
  await build({
    stdin: {
      contents: entrySource(lib),
      resolveDir: root,
      loader: 'js',
      sourcefile: `curio-vendor-${lib.spec}.js`,
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile,
    external: lib.external ?? [],
    plugins: (lib.external ?? []).length > 0 ? [reactGlobalPlugin()] : [],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
}

function reactApiLists(): { react: string[]; reactDom: string[]; jsx: string[]; reactDomClient: string[] } {
  const react = Object.keys(nodeRequire('react') as Record<string, unknown>).filter((n) => IDENT.test(n));
  const reactDom = Object.keys(nodeRequire('react-dom') as Record<string, unknown>).filter(
    (n) => IDENT.test(n) && n !== 'default',
  );
  const jsx = Object.keys(nodeRequire('react/jsx-runtime') as Record<string, unknown>).filter(
    (n) => IDENT.test(n) && n !== 'default',
  );
  const reactDomClient = Object.keys(nodeRequire('react-dom/client') as Record<string, unknown>).filter(
    (n) => IDENT.test(n) && n !== 'default',
  );
  return { react, reactDom, jsx, reactDomClient };
}

const reactGlobals = reactApiLists();

function shimModule(globalName: string, names: string[], withDefault: boolean): string {
  const lines = [`const __ns = globalThis.${globalName};`];
  lines.push('if (!__ns) throw new Error("Curio sandbox runtime is missing " + ' + JSON.stringify(globalName) + ');');
  if (withDefault) lines.push('export default __ns.default ?? __ns;');
  for (const name of names) lines.push(`export const ${name} = __ns.${name};`);
  return lines.join('\n');
}

const SHIMS: Record<string, string> = {
  react: shimModule('__curioReact', reactGlobals.react, true),
  'react-dom': shimModule('__curioReactDOM', reactGlobals.reactDom, true),
  'react-dom/client': shimModule('__curioReactDOMClient', reactGlobals.reactDomClient, false),
  'react/jsx-runtime': shimModule('__curioReactJsx', reactGlobals.jsx, false),
  'react/jsx-dev-runtime': [
    shimModule('__curioReactJsx', reactGlobals.jsx, false),
    'export const jsxDEV = __ns.jsxDEV ?? ((type, props, key) => __ns.jsx(type, props, key));',
  ].join('\n'),
};

/**
 * Vendored libraries must share ONE React instance with the artifact itself, so their React
 * imports resolve to globals published by the sandbox shell instead of a bundled copy.
 */
function reactGlobalPlugin(): Plugin {
  return {
    name: 'curio-react-globals',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^(react|react-dom|react-dom\/client|react\/jsx-runtime|react\/jsx-dev-runtime)$/ }, (args) => ({
        path: args.path,
        namespace: 'curio-react-shim',
      }));
      buildApi.onLoad({ filter: /.*/, namespace: 'curio-react-shim' }, (args) => ({
        contents: SHIMS[args.path] ?? '',
        loader: 'js',
      }));
    },
  };
}

function sri(bytes: Uint8Array): string {
  return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

async function main(): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  for (const lib of LIBS) {
    const started = Date.now();
    await bundleLib(lib);
    console.log(`vendor: ${lib.file} (${Date.now() - started}ms)`);
  }

  // Tailwind CSS browser runtime (compiles utility classes at runtime, fully offline).
  const tailwindPath = path.join(root, 'node_modules', TAILWIND_SOURCE);
  await cp(tailwindPath, path.join(outDir, TAILWIND_FILE));

  // KaTeX stylesheet + fonts so math renders without a CDN.
  const katexDist = path.join(root, 'node_modules/katex/dist');
  await cp(path.join(katexDist, 'katex.min.css'), path.join(outDir, 'katex.min.css'));
  await cp(path.join(katexDist, 'fonts'), path.join(outDir, 'fonts'), { recursive: true });

  // React Flow (@xyflow/react) stylesheet so flow diagrams style offline.
  const xyflowCss = path.join(root, 'node_modules/@xyflow/react/dist/style.css');
  await cp(xyflowCss, path.join(outDir, 'xyflow.css'));

  // Excalidraw fonts: the whiteboard must render offline, so its font files live in the
  // vendor bundle instead of the library's esm.sh fallback (Phase 2 ED-2).
  const excalidrawFonts = path.join(root, 'apps/web/node_modules/@excalidraw/excalidraw/dist/prod/fonts');
  try {
    await cp(excalidrawFonts, path.join(outDir, 'excalidraw/fonts'), { recursive: true });
    console.log('vendor: copied Excalidraw fonts');
  } catch {
    console.warn('vendor: Excalidraw fonts not found; whiteboard text falls back to system fonts');
  }

  const imports: Record<string, string> = {};
  for (const lib of LIBS) {
    imports[lib.spec] = `/vendor/${lib.file}`;
    for (const alias of lib.aliases ?? []) imports[alias] = `/vendor/${lib.file}`;
  }

  const files: Record<string, { path: string; sri: string; bytes: number }> = {};
  const names = [
    ...LIBS.map((lib) => lib.file),
    TAILWIND_FILE,
    'katex.min.css',
    'xyflow.css',
  ];
  for (const name of names) {
    const bytes = await readFile(path.join(outDir, name));
    files[name] = { path: `/vendor/${name}`, sri: sri(bytes), bytes: bytes.byteLength };
  }

  const manifest = {
    generated_at: new Date().toISOString(),
    importmap: { imports },
    tailwind: { path: `/vendor/${TAILWIND_FILE}`, sri: files[TAILWIND_FILE]?.sri },
    katexCss: { path: '/vendor/katex.min.css', sri: files['katex.min.css']?.sri },
    libraries: LIBS.map((lib) => ({
      spec: lib.spec,
      path: `/vendor/${lib.file}`,
      sri: files[lib.file]?.sri,
      bytes: files[lib.file]?.bytes,
    })),
    files,
  };
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`vendor: wrote manifest.json with ${Object.keys(files).length} files`);
}

await main();
