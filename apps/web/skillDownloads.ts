import { readFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import type { Plugin } from 'vite';

/** Package only the reviewed, repository-owned skill. No runtime downloads or user paths. */
export function skillDownloads(): Plugin {
  const paths = ['SKILL.md', 'references/authoring.md', 'references/operations.md', 'references/setup.md'];
  const files: Record<string, Uint8Array> = {};
  for (const path of paths) {
    files[`curio/${path}`] = readFileSync(new URL(`../../skills/curio/${path}`, import.meta.url));
  }
  const downloads = new Map([
    ['skills/SKILL.md', files['curio/SKILL.md']!],
    ['skills/curio.zip', zipSync(files, { mtime: new Date(2000, 0, 1) })],
  ]);
  return {
    name: 'curio-skill-downloads',
    generateBundle() {
      for (const [fileName, source] of downloads) this.emitFile({ type: 'asset', fileName, source });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.slice(1);
        const bytes = name && downloads.get(name);
        if (!bytes) return next();
        res.setHeader('Content-Type', name.endsWith('.zip') ? 'application/zip' : 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${name.slice('skills/'.length)}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(bytes);
      });
    },
  };
}
