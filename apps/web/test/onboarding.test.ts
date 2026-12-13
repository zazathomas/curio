import { describe, expect, it } from 'vitest';
import { deploymentUrl, hostSetup, HOSTS, needsRemoteEndpoint, skillCommand } from '../src/lib/onboarding';

describe('first-run host setup', () => {
  it('uses the configured deployment path in every host and in CLI diagnostics', () => {
    const base = deploymentUrl('https://curio.example/team/');
    expect(base).toBe('https://curio.example/team');
    for (const host of HOSTS) {
      const { value, login, doctor } = hostSetup(host, base!);
      expect(value).toContain(host === 'Stdio host' ? base! : `${base}/mcp`);
      expect(value).not.toMatch(/CURIO_TOKEN|Bearer|curio:share|curio:delete/);
      expect(login).toBe(`node packages/curio-mcp/dist/cli.js login --url ${base}`);
      expect(doctor).toBe(`node packages/curio-mcp/dist/cli.js doctor --url ${base}`);
    }
    expect(JSON.parse(hostSetup('opencode', base!).value)).toMatchObject({ mcp: { curio: { type: 'remote', url: `${base}/mcp` } } });
    expect(JSON.parse(hostSetup('Stdio host', base!).value)).toMatchObject({ mcpServers: { curio: { env: { CURIO_URL: base } } } });
  });

  it('targets each CLI explicitly and does not suggest a CLI installer for web hosts', () => {
    for (const [host, id] of [['Claude Code', 'claude-code'], ['Codex', 'codex'], ['pi', 'pi'], ['opencode', 'opencode']] as const) {
      expect(skillCommand(host)).toBe(`npx skills add zazathomas/curio --skill curio --agent ${id}`);
    }
    for (const host of ['Claude Web', 'ChatGPT Web'] as const) {
      expect(skillCommand(host)).toBeNull();
      expect(hostSetup(host, 'https://example.com/team').value).toBe('https://example.com/team/mcp');
    }
  });

  it('warns about local and private addresses even with HTTPS', () => {
    for (const host of ['localhost', 'curio.localhost', 'curio.home.ts.net', '[::1]', '127.0.0.1', '10.0.0.2', '192.168.2.4', '172.31.0.4', '100.87.1.2', '[fd00::1]']) {
      expect(needsRemoteEndpoint(`https://${host}:3000`)).toBe(true);
    }
    expect(needsRemoteEndpoint('http://example.com')).toBe(true);
    expect(needsRemoteEndpoint('https://curio.example.com')).toBe(false);
  });

  it('refuses credentials, fragments, query strings and non-HTTP destinations', () => {
    for (const value of [undefined, '/relative', 'file:///tmp', 'https://user@example.org', 'https://example.org?query', 'https://example.org#hash']) {
      expect(deploymentUrl(value)).toBeNull();
    }
  });

  it('quotes shell metacharacters without changing the server path in JSON', () => {
    const base = "https://example.org/it'$";
    expect(hostSetup('pi', base).value).toContain("'https://example.org/it'\\''$/mcp'");
    expect(JSON.parse(hostSetup('opencode', base).value).mcp.curio.url).toBe(`${base}/mcp`);
  });
});
