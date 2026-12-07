import { readFile, readdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(root, 'scripts/docs-artifact');
const slug = 'noble-ridge-4b0185';
const endpoint = `https://curio.z3cyber.dev/api/v1/artifacts/${slug}`;
const read = (file) => readFile(file, 'utf8');

async function markdownFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && /\.md$/i.test(entry.name) ? [relative(root, path).split(sep).join('/')] : [];
  }));
  return files.flat().sort();
}

export async function buildDocsBundle(revision) {
  const metadata = JSON.parse(await read(resolve(source, 'pages.json')));
  const paths = new Set(await markdownFiles(resolve(root, 'docs')));
  // The repository index duplicates the artifact's sidebar, so it is never published.
  paths.delete('docs/README.md');
  const pages = metadata.filter(({ path }) => !path.startsWith('docs/') || paths.has(path));
  const known = new Set(pages.map(({ path }) => path));
  const ids = new Set();
  for (const { id } of pages) {
    if (id === 'home' || ids.has(id)) throw new Error(`Duplicate or reserved doc ID: ${id}`);
    ids.add(id);
  }
  for (const path of paths) {
    if (known.has(path)) continue;
    const id = path.slice('docs/'.length, -'.md'.length).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id || id === 'home' || ids.has(id)) throw new Error(`Assign a unique doc ID to ${path} in pages.json.`);
    ids.add(id);
    pages.push({ id, path, group: 'More guides', summary: '' });
  }
  const docs = await Promise.all(pages.map(async (page) => {
    const body = await read(page.path ? resolve(root, page.path) : resolve(source, 'quickstart.md'));
    const title = page.title ?? /^#\s+([^\n]+)$/m.exec(body)?.[1]?.trim() ?? page.id;
    return { ...page, title, nav: page.nav ?? title, body };
  }));
  return {
    'App.tsx': await read(resolve(source, 'App.tsx')),
    'styles.ts': await read(resolve(source, 'styles.ts')),
    'docs.ts': `export const revision = ${JSON.stringify(revision)};\nexport const docs = ${JSON.stringify(docs)};\n`,
  };
}

async function api(token, method, body) {
  const response = await fetch(endpoint, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const hint = response.status === 409 ? ' The artifact changed during sync; run the workflow again.' : '';
    throw new Error(`Curio ${method} returned HTTP ${response.status}.${hint}`);
  }
  return response.json();
}

async function main() {
  const [revision, mode] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}$/.test(revision ?? '') || (mode !== undefined && mode !== '--check')) {
    throw new Error('Usage: node scripts/sync-docs-artifact.mjs <full Git commit SHA> [--check]');
  }
  const files = await buildDocsBundle(revision);
  if (mode === '--check') {
    console.log(`Built ${Object.keys(files).length} bundle files (${Buffer.byteLength(JSON.stringify(files))} bytes).`);
    return;
  }

  const token = process.env.CURIO_DOCS_TOKEN;
  if (!token) throw new Error('Set CURIO_DOCS_TOKEN to an artifact-scoped Curio token with read and write access.');
  const current = await api(token, 'GET');
  if (current.slug !== slug || current.type !== 'application/vnd.curio.react' ||
      !Number.isSafeInteger(current.current_version) || current.current_version < 1 ||
      current.version?.version !== current.current_version || !current.version.files) {
    throw new Error('Curio did not return the current React bundle for the docs artifact.');
  }
  const previous = current.version.files;
  if (Object.keys(previous).length === Object.keys(files).length &&
      Object.entries(files).every(([name, content]) => previous[name] === content)) {
    console.log(`Docs are already in sync at version ${current.current_version}.`);
    return;
  }

  const updated = await api(token, 'PUT', {
    files,
    parent_version: current.current_version,
    change_note: `Sync documentation from GitHub (${revision.slice(0, 7)})`,
  });
  if (updated.slug !== slug || updated.version !== current.current_version + 1) {
    throw new Error('Curio did not publish the next version. Check artifact policy and any pending proposals or approvals.');
  }
  console.log(`Published Curio docs version ${updated.version} from ${revision}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
