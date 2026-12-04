#!/usr/bin/env node
/** Container health probe: exits 0 only when /healthz answers 200. */
const port = process.env.PORT ?? '3000';
try {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`);
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
