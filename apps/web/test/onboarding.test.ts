import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (relativePath: string) => readFileSync(`${webRoot}${relativePath}`, 'utf8');

/** The `@keyframes <name>` body, so motion assertions cannot drift into a neighbouring rule. */
function keyframes(styles: string, name: string): string {
  const start = styles.indexOf(`@keyframes ${name}`);
  expect(start, `@keyframes ${name} exists`).toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf('\n}', start));
}

/**
 * Getting Started motion and geometry (source-level): the guide must open in place and
 * change steps without resizing its dialog or reflowing its sidebar.
 */
describe('getting started motion and geometry', () => {
  const guide = read('src/components/GettingStarted.tsx');
  const setup = read('src/components/AgentSetup.tsx');
  const gallery = read('src/pages/GalleryPage.tsx');
  const styles = read('src/styles.css');

  it('focuses the step heading without scrolling the freshly animated pane', () => {
    expect(guide).toContain('panelTitle.current?.focus({ preventScroll: true })');
    expect(guide).toMatch(/<h3 ref=\{panelTitle\}/);
    expect(guide).toContain('panelScroll.current.scrollTop = 0');
    expect(guide).toMatch(/ref=\{panelScroll\}/);
  });

  it('pins the desktop dialog height and scrolls each column independently', () => {
    expect(guide).toContain('max-h-[min(88dvh,42rem)]');
    expect(guide).toContain('md:h-[min(82dvh,40rem)]');
    // The outer grid keeps its width and never grows a scrollbar of its own on desktop.
    expect(guide).toMatch(/overflow-y-auto md:grid-cols-\[16\.5rem_minmax\(0,1fr\)\] md:overflow-hidden/);
    expect(guide).toContain('md:min-h-0 md:overflow-y-auto');
    expect(guide).toMatch(/className="curio-step-enter[^"]*overflow-y-auto[^"]*\[scrollbar-gutter:stable\]/);
    // The async status region reserves its final height instead of pushing the buttons down.
    expect(guide).toContain('role="status" className="min-h-[4.5rem]"');
  });

  it('keeps step labels from reflowing when the active step changes', () => {
    expect(guide).not.toContain('transition-all');
    expect(guide).toContain(
      'group flex w-full items-start gap-2.5 rounded-[var(--radius-control)] border px-2.5 py-2.5 text-left font-medium transition-colors duration-150',
    );
    const activeClasses = guide.match(/\$\{\s*isCurrent\s*\?\s*'([^']*)'/)?.[1] ?? '';
    expect(activeClasses).toContain('shadow-[inset_3px_0_0_var(--color-primary)]');
    expect(activeClasses).not.toMatch(/font-(?:semibold|bold)/);
  });

  it('highlights a host with colour, not weight, and settles the chosen panel', () => {
    expect(setup).not.toContain('has-[:checked]:font-semibold');
    expect(setup).toContain('font-medium transition-colors duration-150');
    expect(setup).toContain('has-[:checked]:border-[var(--color-primary)]');
    expect(setup).toContain('has-[:checked]:bg-[var(--color-tint)]');
    expect(setup).toMatch(/<div key=\{host\} className="curio-step-enter space-y-2">/);
  });

  it('uses short, non-overshooting keyframes that still honour reduced motion', () => {
    const dialog = keyframes(styles, 'curio-dialog-pop');
    expect(dialog).toContain('transform: translateY(4px) scale(0.992)');
    expect(dialog).toContain('transform: translateY(0) scale(1)');

    const step = keyframes(styles, 'curio-step-enter');
    expect(step).toContain('transform: translateY(3px)');
    expect(step).toContain('transform: translateY(0)');
    expect(step).not.toContain('translateX');

    const check = keyframes(styles, 'curio-check-pop');
    expect(check).toContain('transform: scale(0.88)');
    expect(check).toContain('transform: scale(1)');
    expect(check).not.toMatch(/1\.15/);

    expect(styles).toMatch(/\.curio-overlay-in \{\s*animation: curio-overlay-in 180ms ease-out;/);
    expect(styles).toMatch(/\.curio-dialog-pop \{\s*animation: curio-dialog-pop 180ms cubic-bezier\(0\.22, 1, 0\.36, 1\);/);
    expect(styles).toMatch(/\.curio-step-enter \{\s*animation: curio-step-enter 160ms cubic-bezier\(0\.22, 1, 0\.36, 1\);/);
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.curio-dialog-pop,[\s\S]*?\.curio-step-enter,[\s\S]*?\.curio-check-pop \{[\s\S]*?animation: none !important;/);
  });

  it('opens the guide without an inline loading line pushing the gallery down', () => {
    expect(gallery).toContain('<Suspense fallback={null}>');
    expect(gallery).not.toContain('Loading guide');
    expect(gallery).toMatch(/function preloadGettingStarted\(\): void \{[\s\S]*?import\('\.\.\/components\/GettingStarted\.tsx'\)/);
    expect(gallery).toContain('onPointerEnter={preloadGettingStarted}');
    expect(gallery).toContain('onFocus={preloadGettingStarted}');
    // The toggle keeps its copy and its test id.
    expect(gallery).toContain("{guideOpen ? 'Hide guide' : 'Getting started'}");
    expect(gallery).toContain('data-testid="getting-started-toggle"');
  });
});
