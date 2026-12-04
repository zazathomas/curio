#!/usr/bin/env node
/** Copy hand-authored SQL migrations next to the compiled output (dist/db/migrations). */
import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src', 'db', 'migrations');
const dest = path.join(here, '..', 'dist', 'db', 'migrations');
await mkdir(dest, { recursive: true });
await cp(src, dest, { recursive: true });
process.stdout.write(`[build] copied migrations to ${path.relative(process.cwd(), dest)}\n`);
