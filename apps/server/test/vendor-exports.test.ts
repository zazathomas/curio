import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const vendor = fileURLToPath(new URL('../vendor/', import.meta.url));
const manifest = JSON.parse(readFileSync(`${vendor}manifest.json`, 'utf8')) as { importmap: { imports: Record<string, string> } };

/**
 * One missing export stops a whole artifact from loading, and `export *` never carries the default
 * export, so `import mermaid from 'mermaid'` needs the bundle to add it explicitly.
 */
async function hasDefaultExport(specifier: string, external: string[] = []): Promise<boolean> {
  return build({
    stdin: { contents: `export { default } from ${JSON.stringify(specifier)};`, resolveDir: root },
    bundle: true, write: false, format: 'esm', platform: 'browser', logLevel: 'silent', external,
  }).then(() => true, () => false);
}

describe('vendored artifact libraries', () => {
  const libraries = [
    'lucide-react', 'recharts', 'chart.js', 'd3', 'mermaid', 'katex', 'highlight.js', '@tanstack/react-table', 'marked',
    'dompurify', '@xyflow/react', 'clsx', 'tailwind-merge', 'date-fns', 'papaparse', 'motion/react',
  ];

  it.each(libraries)('%s keeps the default export its package has', async (name) => {
    const file = manifest.importmap.imports[name]?.split('?')[0]?.split('/').pop();
    expect(file, `${name} is in the import map`).toBeTruthy();
    if (!(await hasDefaultExport(name, ['react', 'react-dom', 'react/jsx-runtime']))) return;
    expect(await hasDefaultExport(`${vendor}${file}`), `import x from '${name}' works in artifacts`).toBe(true);
  });

  it('keeps lucide brand icons that newer releases dropped', () => {
    const source = readFileSync(`${vendor}lucide-react.js`, 'utf8');
    for (const icon of ['Github', 'Linkedin', 'Twitter', 'Slack']) expect(source).toMatch(new RegExp(`\\bas ${icon}\\b`));
  });
});
