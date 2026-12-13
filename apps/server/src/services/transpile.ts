/**
 * Server-side JSX/TSX transpilation on publish (CM-2, RD-1).
 *
 * Vendored bare specifiers stay `external` so they resolve through the sandbox import map
 * at runtime; relative imports inside multi-file bundles are bundled. Syntax errors are
 * returned with file/line/column so agents can fix them in the same turn (AI-7).
 */

import { build, transform, type Plugin } from 'esbuild';
import { AsyncLocalStorage } from 'node:async_hooks';
import { WorkLaneGate } from './workLimits.js';

/** Bare specifiers provided by `/vendor/*` + the import map (never bundled). */
export const VENDORED_SPECIFIERS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'lucide-react',
  'recharts',
  'd3',
  'chart.js',
  'mermaid',
  'katex',
  'highlight.js',
  '@tailwindcss/browser',
  '@curio/ui',
  '@tanstack/react-table',
  'marked',
  'dompurify',
  '@xyflow/react',
  'reactflow',
  'clsx',
  'tailwind-merge',
  'date-fns',
  'papaparse',
  'motion',
  'framer-motion',
] as const;

export const VENDORED_MODULES = VENDORED_SPECIFIERS;

/**
 * The compilation gate belongs to the app whose request is doing the publishing. An
 * `AsyncLocalStorage` binding (installed once by `createApp`) keeps two live app instances
 * in one process from sharing, or overwriting, each other's admission limits and metrics.
 * Work outside any request (background sweeps) uses a safe default-capped fallback gate.
 */
const transpileLimits = new AsyncLocalStorage<WorkLaneGate>();
const fallbackTranspileGate = WorkLaneGate.create('transpile');

/** Run `work` with this app's transpile gate bound to the async call tree. */
export function runWithTranspileWorkLimit<T>(gate: WorkLaneGate, work: () => T): T {
  return transpileLimits.run(gate, work);
}

/** The gate bound to the current request, or the safe shared fallback outside a request. */
export function transpileWorkLimit(): WorkLaneGate {
  return transpileLimits.getStore() ?? fallbackTranspileGate;
}

function isVendored(path: string): boolean {
  return VENDORED_SPECIFIERS.some((spec) => path === spec || path.startsWith(`${spec}/`));
}

function isBareSpecifier(path: string): boolean {
  if (path.startsWith('.') || path.startsWith('/')) return false;
  if (/^(?:https?:|data:|blob:)/i.test(path)) return false;
  return true;
}

function unsupportedBareImportMessage(spec: string): string {
  return (
    `Unsupported bare import "${spec}". Curio's offline sandbox only provides these vendored modules: ` +
    `${VENDORED_SPECIFIERS.join(', ')}. Replace "${spec}" with a vendored module, standard Web APIs, or a relative bundle import (./...).`
  );
}

export interface TranspileError {
  ok: false;
  error: 'transpile_failed';
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
  snippet: string | null;
}

export interface TranspileSuccess {
  ok: true;
  js: string;
  warnings: string[];
}

export type TranspileResult = TranspileSuccess | TranspileError;

export interface TranspileInput {
  content?: string | null;
  files?: Record<string, string> | null;
  entrypoint?: string | undefined;
}

const DEFAULT_ENTRYPOINTS = ['App.tsx', 'App.jsx', 'App.ts', 'App.js'];

function resolveRelativeInFiles(
  files: Record<string, string>,
  fromFile: string,
  target: string,
): string | null {
  const fromDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const combined = fromDir ? `${fromDir}/${target}` : target;
  const parts: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  const candidate = parts.join('/');
  const candidates = [
    candidate,
    `${candidate}.tsx`,
    `${candidate}.ts`,
    `${candidate}.jsx`,
    `${candidate}.js`,
    `${candidate}.mjs`,
    `${candidate}.json`,
    `${candidate}.css`,
    `${candidate}/index.tsx`,
    `${candidate}/index.ts`,
    `${candidate}/index.jsx`,
    `${candidate}/index.js`,
  ];
  return candidates.find((p) => Object.hasOwn(files, p)) ?? null;
}

/** An open template literal, or a `${` expression with its brace depth (to find its closing `}`). */
type ScanFrame = { kind: 'template' } | { kind: 'expression'; depth: number };

/**
 * Blanks comments, string contents and template literal text with spaces so that only real
 * code is left for import matching. Newlines are kept so offsets still line up with `source`.
 *
 * String quotes stay in place, so an import specifier still reads as a quoted literal and its
 * text can be read back from the source. `${...}` expressions stay visible because a dynamic
 * `import()` there is real code; nested strings, templates and comments inside the expression
 * are blanked by the same scan. Regex literals and JSX text are not modelled: a quote inside
 * either can hide an import on the same line, but esbuild still resolves any import that is
 * actually used.
 */
function maskLiterals(source: string): string {
  const chars = source.split('');
  const blank = (index: number): void => {
    if (index < chars.length && chars[index] !== '\n') chars[index] = ' ';
  };
  /** Open template literals and `${` expressions, innermost last. */
  const frames: ScanFrame[] = [];
  let quote: "'" | '"' | null = null;

  let i = 0;
  while (i < source.length) {
    const c = source.charAt(i);
    const next = source.charAt(i + 1);

    if (quote) {
      if (c === '\\') {
        // Escaped character or line continuation; never a terminator.
        blank(i++);
        blank(i++);
      } else if (c === quote) {
        quote = null;
        i++;
      } else {
        blank(i++);
        if (c === '\n') quote = null; // Unterminated string (a syntax error): resume on the next line.
      }
      continue;
    }

    const frame = frames[frames.length - 1];
    if (frame?.kind === 'template') {
      if (c === '\\') {
        blank(i++);
        blank(i++);
      } else if (c === '`') {
        blank(i++);
        frames.pop();
      } else if (c === '$' && next === '{') {
        blank(i++);
        blank(i++);
        frames.push({ kind: 'expression', depth: 0 });
      } else {
        blank(i++);
      }
      continue;
    }

    // Top-level code, or the inside of a `${...}` expression.
    if (c === '/' && next === '/') {
      while (i < source.length && source.charAt(i) !== '\n') blank(i++);
    } else if (c === '/' && next === '*') {
      blank(i++);
      blank(i++);
      while (i < source.length && !(source.charAt(i) === '*' && source.charAt(i + 1) === '/')) {
        blank(i++);
      }
      blank(i++);
      blank(i++);
    } else if (c === "'" || c === '"') {
      quote = c;
      i++;
    } else if (c === '`') {
      blank(i++);
      frames.push({ kind: 'template' });
    } else if (frame && c === '{') {
      frame.depth++;
      i++;
    } else if (frame && c === '}') {
      if (frame.depth === 0) {
        blank(i++);
        frames.pop(); // Back to the enclosing template text.
      } else {
        frame.depth--;
        i++;
      }
    } else {
      i++;
    }
  }
  return chars.join('');
}

/**
 * Source-level import validation that runs independently of esbuild's TypeScript
 * unused-import elision, catching unused bare specifiers (e.g. `import fs from 'fs'`)
 * and unresolved relative imports (`./missing`) while allowing `import type` / `export type`.
 * Comments and the contents of string/template literals are blanked first, so text such as
 * `"import('fs')"` inside a literal is never mistaken for an import.
 */
function validateSourceImports(
  content: string,
  filename: string,
  files: Record<string, string> | null,
): TranspileError | null {
  const masked = maskLiterals(content);
  const rawLines = content.split('\n');

  const checkSpec = (spec: string, keywordAt: number): TranspileError | null => {
    if (!spec || isVendored(spec)) return null;
    const before = masked.slice(0, keywordAt);
    const line = before.split('\n').length;
    const lastNl = before.lastIndexOf('\n');
    const column = keywordAt - lastNl;
    const snippet = rawLines[line - 1] ?? null;

    if (spec.startsWith('.')) {
      if (!files) {
        return {
          ok: false,
          error: 'transpile_failed',
          message: `${filename}:${line}:${column}: Unresolved relative import "${spec}". Publish a multi-file bundle to import local files.`,
          file: filename,
          line,
          column,
          snippet,
        };
      }
      if (!resolveRelativeInFiles(files, filename, spec)) {
        return {
          ok: false,
          error: 'transpile_failed',
          message: `${filename}:${line}:${column}: Unresolved relative import "${spec}". Include the file in your bundle or remove the import.`,
          file: filename,
          line,
          column,
          snippet,
        };
      }
      return null;
    }

    if (isBareSpecifier(spec)) {
      return {
        ok: false,
        error: 'transpile_failed',
        message: `${filename}:${line}:${column}: ${unsupportedBareImportMessage(spec)}`,
        file: filename,
        line,
        column,
        snippet,
      };
    }
    return null;
  };

  // Each regex ends with the quoted specifier (group 2, or group 1 for dynamic imports).
  // Its contents are blanked in `masked`, so the real text is read from `content`.
  const specifierOf = (match: RegExpExecArray): string => {
    const end = (match.index ?? 0) + match[0].length;
    const blanked = match[match.length - 1] ?? '';
    return content.slice(end - blanked.length + 1, end - 1);
  };
  // Statement matches start at the `;` or newline before the keyword; report the keyword itself.
  const keywordAt = (match: RegExpExecArray): number =>
    (match.index ?? 0) + Math.max(0, match[0].search(/\b(?:import|export)\b/));

  // Match static import statements (with `from` or side-effect `import 'spec'`).
  const importRe = /(?:^|[;\n])\s*import\s+(?:(type)\s+)?(?:[^;'"\n]*?\bfrom\s+)?(['"][^'"]+['"])/g;
  for (const match of masked.matchAll(importRe)) {
    if (match[1]) continue; // import type
    const err = checkSpec(specifierOf(match), keywordAt(match));
    if (err) return err;
  }

  // Match `export ... from 'spec'` re-exports.
  const exportFromRe = /(?:^|[;\n])\s*export\s+(?:(type)\s+)?[^;'"\n]*?\bfrom\s+(['"][^'"]+['"])/g;
  for (const match of masked.matchAll(exportFromRe)) {
    if (match[1]) continue; // export type ... from
    const err = checkSpec(specifierOf(match), keywordAt(match));
    if (err) return err;
  }

  // Match dynamic `import('spec')` anywhere an expression is allowed.
  const dynRe = /\bimport\s*\(\s*(['"][^'"]+['"])(?=\s*\))/g;
  for (const match of masked.matchAll(dynRe)) {
    const err = checkSpec(specifierOf(match), keywordAt(match));
    if (err) return err;
  }

  return null;
}

function resolveEntrypoint(files: Record<string, string>, requested?: string): string | null {
  if (requested && files[requested] !== undefined) return requested;
  for (const candidate of DEFAULT_ENTRYPOINTS) {
    if (files[candidate] !== undefined) return candidate;
  }
  return null;
}

/** Virtual filesystem plugin so bundles compile without touching disk. */
function virtualFs(files: Record<string, string>): Plugin {
  const resolvePath = (from: string, target: string): string | null => {
    const baseDir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    const segments = (baseDir ? `${baseDir}/${target}` : target).split('/');
    const stack: string[] = [];
    for (const segment of segments) {
      if (segment === '.' || segment === '') continue;
      if (segment === '..') {
        if (stack.length === 0) return null;
        stack.pop();
        continue;
      }
      stack.push(segment);
    }
    const candidate = stack.join('/');
    const candidates = [
      candidate,
      `${candidate}.tsx`,
      `${candidate}.ts`,
      `${candidate}.jsx`,
      `${candidate}.js`,
      `${candidate}/index.tsx`,
      `${candidate}/index.ts`,
      `${candidate}/index.js`,
    ];
    return candidates.find((path) => files[path] !== undefined) ?? null;
  };

  return {
    name: 'curio-virtual-fs',
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, (args) => {
        // Entry point: resolve straight from the virtual filesystem.
        if (!args.importer) {
          return files[args.path] !== undefined
            ? { path: args.path, namespace: 'curio' }
            : { path: args.path, external: true };
        }
        if (isVendored(args.path)) return { path: args.path, external: true };
        if (args.path.startsWith('.')) {
          const resolved = resolvePath(args.importer || 'index.tsx', args.path);
          if (resolved) return { path: resolved, namespace: 'curio' };
          return {
            errors: [
              {
                text: `Unresolved relative import "${args.path}". Include the file in your bundle or remove the import.`,
              },
            ],
          };
        }
        if (args.path.startsWith('/')) {
          const resolved = resolvePath(args.importer || 'index.tsx', args.path.replace(/^\//, ''));
          if (resolved) return { path: resolved, namespace: 'curio' };
          return { path: args.path, external: true };
        }
        if (isBareSpecifier(args.path)) {
          return { errors: [{ text: unsupportedBareImportMessage(args.path) }] };
        }
        // Non-bare URL import (e.g. https://): leave external so render/CSP decides at runtime.
        return { path: args.path, external: true };
      });
      buildApi.onLoad({ filter: /.*/, namespace: 'curio' }, (args) => ({
        contents: files[args.path] ?? '',
        loader: loaderFor(args.path),
      }));
    },
  };
}

function loaderFor(path: string): 'tsx' | 'ts' | 'jsx' | 'js' | 'json' | 'css' | 'text' {
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.ts')) return 'ts';
  if (path.endsWith('.jsx')) return 'jsx';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'js';
  if (path.endsWith('.json')) return 'json';
  if (path.endsWith('.css')) return 'css';
  return 'text';
}

function formatError(
  error: { text: string; location?: { file?: string; line?: number; column?: number; lineText?: string } | null },
  fallbackFile: string | null,
): TranspileError {
  const location = error.location ?? null;
  const rawFile = location?.file ?? fallbackFile;
  const file = rawFile ? rawFile.replace(/^curio:/, '') : null;
  const line = location?.line ?? null;
  const column = location?.column ?? null;
  const where = file ? `${file}${line ? `:${line}${column ? `:${column}` : ''}` : ''}: ` : '';
  return {
    ok: false,
    error: 'transpile_failed',
    message: `${where}${error.text}`,
    file,
    line,
    column,
    snippet: location?.lineText ?? null,
  };
}

/** Validate runtime bare specifiers in a single-file TSX/JSX snippet without changing transform output. */
async function validateSingleFileBareSpecifiers(content: string, filename: string): Promise<TranspileError | null> {
  try {
    await build({
      entryPoints: [filename],
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      target: 'es2022',
      platform: 'browser',
      absWorkingDir: '/virtual',
      logLevel: 'silent',
      sourcemap: false,
      tsconfigRaw: '{"compilerOptions":{"importsNotUsedAsValues":"preserve"}}',
      plugins: [
        {
          name: 'curio-single-bare-check',
          setup(buildApi) {
            buildApi.onResolve({ filter: /.*/ }, (args) => {
              if (!args.importer) return { path: args.path, namespace: 'curio' };
              if (isVendored(args.path)) return { path: args.path, external: true };
              if (args.path.startsWith('.')) {
                return {
                  errors: [
                    {
                      text: `Unresolved relative import "${args.path}". Publish a multi-file bundle to import local files.`,
                    },
                  ],
                };
              }
              if (isBareSpecifier(args.path)) {
                return { errors: [{ text: unsupportedBareImportMessage(args.path) }] };
              }
              return { path: args.path, external: true };
            });
            buildApi.onLoad({ filter: /.*/, namespace: 'curio' }, () => ({
              contents: content,
              loader: loaderFor(filename),
            }));
          },
        },
      ],
    });
    return null;
  } catch (error) {
    const esbuildError = error as {
      errors?: { text: string; location?: { file?: string; line?: number; column?: number; lineText?: string } | null }[];
    };
    const first = esbuildError.errors?.[0];
    if (first) return formatError(first, filename);
    return {
      ok: false,
      error: 'transpile_failed',
      message: (error as Error).message,
      file: filename,
      line: null,
      column: null,
      snippet: null,
    };
  }
}

/** Transpile a single TSX/JSX source string (no bundling). */
export async function transpileSingleFile(content: string, filename = 'App.tsx'): Promise<TranspileResult> {
  try {
    const result = await transform(content, {
      loader: 'tsx',
      format: 'esm',
      jsx: 'automatic',
      target: 'es2022',
      sourcefile: filename,
      sourcemap: false,
      logLevel: 'silent',
    });
    const sourceImportError = validateSourceImports(content, filename, null);
    if (sourceImportError) return sourceImportError;
    const bareError = await validateSingleFileBareSpecifiers(content, filename);
    if (bareError) return bareError;
    return { ok: true, js: result.code, warnings: result.warnings.map((w) => w.text) };
  } catch (error) {
    const esbuildError = error as { errors?: { text: string; location?: { line?: number; column?: number; lineText?: string } | null }[] };
    const first = esbuildError.errors?.[0];
    if (first) return formatError({ ...first, location: first.location ? { ...first.location, file: filename } : null }, filename);
    return {
      ok: false,
      error: 'transpile_failed',
      message: (error as Error).message,
      file: filename,
      line: null,
      column: null,
      snippet: null,
    };
  }
}

/** Transpile + bundle a multi-file React artifact. */
export async function transpileBundle(
  files: Record<string, string>,
  entrypoint?: string,
): Promise<TranspileResult> {
  const entry = resolveEntrypoint(files, entrypoint);
  if (!entry) {
    return {
      ok: false,
      error: 'transpile_failed',
      message: 'React bundles require an entrypoint file: App.tsx (or App.jsx).',
      file: null,
      line: null,
      column: null,
      snippet: null,
    };
  }
  for (const [filePath, fileContent] of Object.entries(files)) {
    if (/\.(?:tsx|ts|jsx|js|mjs)$/i.test(filePath)) {
      const sourceImportError = validateSourceImports(fileContent, filePath, files);
      if (sourceImportError) return sourceImportError;
    }
  }
  try {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      target: 'es2022',
      platform: 'browser',
      absWorkingDir: '/virtual',
      plugins: [virtualFs(files)],
      logLevel: 'silent',
      sourcemap: false,
      external: [...VENDORED_SPECIFIERS],
    });
    const output = result.outputFiles?.[0];
    if (!output) {
      return {
        ok: false,
        error: 'transpile_failed',
        message: 'Bundling produced no output.',
        file: entry,
        line: null,
        column: null,
        snippet: null,
      };
    }
    return { ok: true, js: output.text, warnings: result.warnings.map((w) => w.text) };
  } catch (error) {
    const esbuildError = error as {
      errors?: { text: string; location?: { file?: string; line?: number; column?: number; lineText?: string } | null }[];
    };
    const first = esbuildError.errors?.[0];
    if (first) return formatError(first, entry);
    return {
      ok: false,
      error: 'transpile_failed',
      message: (error as Error).message,
      file: entry,
      line: null,
      column: null,
      snippet: null,
    };
  }
}

export async function transpile(input: TranspileInput): Promise<TranspileResult> {
  const compile = async (): Promise<TranspileResult> =>
    input.files && Object.keys(input.files).length > 0
      ? transpileBundle(input.files, input.entrypoint)
      : transpileSingleFile(input.content ?? '');
  // A saturated compiler lane refuses promptly instead of retaining unbounded esbuild work.
  return transpileWorkLimit().run(compile);
}
