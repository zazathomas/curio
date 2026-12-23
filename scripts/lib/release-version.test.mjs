/** Every place that names the current Curio release must name the same one. */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const read = (file) => readFileSync(new URL(file, root), 'utf8');
const { version } = JSON.parse(read('package.json'));

describe(`release version ${version}`, () => {
  const manifests = ['apps', 'packages'].flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${dir}/${entry.name}/package.json`),
  );

  it.each(manifests)('%s', (file) => {
    expect(JSON.parse(read(file)).version).toBe(version);
  });

  it('Helm chart version and default image tag', () => {
    const chart = read('charts/curio/Chart.yaml');
    expect(/^version: (.+)$/m.exec(chart)?.[1]).toBe(version);
    expect(/^appVersion: "(.+)"$/m.exec(chart)?.[1]).toBe(version);
  });

  it.each(['README.md', 'docs/agents.md', 'packages/curio-mcp/README.md', 'apps/web/src/lib/onboarding.ts'])(
    'pinned install commands in %s',
    (file) => {
      const pins = [...read(file).matchAll(/curio-mcp@(\d[\w.-]*\w)/g)].map((match) => match[1]);
      expect(pins.length).toBeGreaterThan(0);
      expect(new Set(pins)).toEqual(new Set([version]));
    },
  );

  it('example chart version in the deployment guide', () => {
    expect(/charts\/curio \\\n\s+--version (\S+)/.exec(read('docs/deployment.md'))?.[1]).toBe(version);
  });

  it.each([
    'apps/server/src/routes/mcp/contracts.ts', 'apps/server/src/services/connectors.ts', 'apps/server/src/services/mcpApp.ts',
    'packages/curio-mcp/src/doctor.ts', 'packages/curio-mcp/src/agent/runners.ts',
  ])('%s reads its version instead of hard-coding one', (file) => {
    expect(read(file)).not.toMatch(/version: ['"]\d/);
  });
});
