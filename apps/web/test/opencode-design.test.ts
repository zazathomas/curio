import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * OpenCode design language verification (OPENCODE-DESIGN-PLAN.md §1 and §3).
 *
 * These are source-level invariants for the restyle, complementing the WCAG contrast
 * checks in `theme-contrast.test.ts`. They fail if a future change reintroduces rounded
 * geometry, blue primary fills, an external font/icon CDN, or drops the numbered bottom
 * nav — i.e. the exact regressions a visual review would otherwise have to catch.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

const sourceFiles = globSync('src/**/*.{ts,tsx,css}', { cwd: webRoot }).filter((file) => !file.endsWith('.test.ts'));
const styleFiles = globSync('public/**/*.{js,css,html}', { cwd: webRoot });

describe('OpenCode monochrome actions', () => {
  it('never uses the accent blue as a primary fill (links and focus rings only)', () => {
    const offenders = sourceFiles.filter((file) => /bg-\[var\(--color-accent\)\]/.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('uses inverted ink for primary actions', () => {
    const users = sourceFiles.filter((file) => /bg-\[var\(--color-ink\)\]/.test(read(file)));
    // The shell, overlays, and every page with a primary action must carry the motif.
    for (const expected of [
      'src/components/Layout.tsx',
      'src/components/EmptyState.tsx',
      'src/components/NewArtifactModal.tsx',
      'src/components/ShareDialog.tsx',
      'src/components/ShortcutsModal.tsx',
      'src/pages/GalleryPage.tsx',
      'src/pages/ArtifactPage.tsx',
      'src/pages/SettingsPage.tsx',
      'src/pages/SignInPage.tsx',
      'src/pages/ConfirmActionPage.tsx',
      'src/pages/AdminPage.tsx',
    ]) {
      expect(users, `${expected} keeps a monochrome primary action`).toContain(expected);
    }
    // Every inverted-ink fill is paired with inverted-ink text on the same element.
    for (const file of users) {
      const text = read(file);
      for (const match of text.matchAll(/className=(?:"|\{`)([^"`]*)bg-\[var\(--color-ink\)\]([^"`]*)/g)) {
        const classes = `${match[1] ?? ''}${match[2] ?? ''}`;
        if (!/text-\[var\(--color-ink-inverted\)\]/.test(classes)) {
          // Progress bars and decor elements legitimately use the fill without text.
          expect(classes, `unpaired inverted ink fill in ${file}`).toMatch(/h-full|ratio|progress|w-/);
        }
      }
    }
  });
});

describe('OpenCode sharp geometry', () => {
  it('declares no rounded-* utility anywhere in the app source', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles.filter((entry) => /\.tsx$/.test(entry))) {
      // Strip block comments so prose about the old geometry cannot trip the scan.
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const match of code.matchAll(/(?<![\w-])rounded(-[a-z0-9[\]-]+)?(?![\w-])|\]:rounded\b/g)) {
        offenders.push(`${file}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forces 0px corners and hairline borders from the stylesheet', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/border-radius:\s*0;/);
    expect(styles).toMatch(/--color-line:\s*#e0e0e0/);
    expect(styles).toMatch(/--color-line-strong:\s*#d2d2d2/);
  });

  it('keeps drop shadows for floating overlays only', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/\.curio-overlay-shadow\s*\{[^}]*box-shadow:\s*0 4px 12px/);
    // No Tailwind shadow utilities on flat surfaces (cards, headers, tables).
    for (const file of sourceFiles) {
      expect(read(file), file).not.toMatch(/\bshadow-(sm|md|lg|xl|2xl)\b/);
    }
  });
});

describe('OpenCode typography', () => {
  it('uses monospace display headings with weight 400', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-family:\s*var\(--font-mono\)/,
    );
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-weight:\s*400/,
    );
    // Artifact-authored content keeps its own document typography inside the editor.
    expect(styles).toMatch(/:not\(\.prose h1, \.prose h2, \.prose h3\)/);
  });

  it('styles page titles and technical chrome in monospace', () => {
    expect(read('src/pages/GalleryPage.tsx')).toMatch(/<h1 className="font-mono text-2xl/);
    expect(read('src/pages/ArtifactPage.tsx')).toMatch(/<h1[\s\S]{0,120}?font-mono/);
    expect(read('src/pages/AdminPage.tsx')).toMatch(/<h1 className="font-mono text-2xl/);
    expect(read('src/pages/SettingsPage.tsx')).toMatch(/<h1 className="font-mono text-2xl/);
    // Table headers are monospace + uppercase with letter-spacing.
    expect(read('src/pages/GalleryPage.tsx')).toMatch(
      /font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/,
    );
  });

  it('loads zero external fonts or icons (offline / air-gap safe)', () => {
    // A remote *resource* reference (script/style/font/image/import) is what would break
    // offline use; a placeholder text URL inside a form is not a request.
    const remoteResource =
      /(?:src|href)=["'`]https?:\/\/|url\(\s*["']?https?:\/\/|@import\s+url\(\s*["']?https?:\/\//i;
    const scanned = [...sourceFiles, ...styleFiles];
    for (const file of scanned) {
      const text = read(file);
      expect(text, `${file} must not load a third-party resource`).not.toMatch(remoteResource);
    }
    // The styling + shell surface must not mention a font/icon CDN at all. (`src/lib/bridge.ts`
    // is exempt: it holds CSP *hint* matchers for CDN URLs an artifact tries to load.)
    for (const file of ['src/styles.css', 'index.html', 'src/components/Layout.tsx', 'public/theme-boot.js']) {
      expect(read(file), `${file} must stay free of font/icon CDNs`).not.toMatch(
        /googleapis|gstatic|jsdelivr|unpkg|fontawesome|use\.typekit/i,
      );
    }
    const styles = read('src/styles.css');
    expect(styles).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(styles).not.toMatch(/@font-face/);
    expect(read('index.html')).not.toMatch(/<link[^>]+https?:\/\//);
  });
});

describe('OpenCode shell', () => {
  const layout = read('src/components/Layout.tsx');
  /** The app header element (brand + right-hand utility cluster). */
  const header = layout.match(/<header\b[^>]*\bdata-app-header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? '';
  /** The desktop bottom bar (`data-app-nav`), not the mobile drawer's `<nav>`. */
  const bottomNav = layout.match(/<nav\b[^>]*\bdata-app-nav\b[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? '';
  /** The bottom nav's collapse/expand toggle button element. */
  const navToggle = layout.match(/<button\b[^>]*\bdata-testid="nav-collapse-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';

  it('renders a numbered monospace bottom bar on desktop and a numbered list in the mobile drawer', () => {
    // Bracketed index markers rendered as `[n]` from the item position.
    expect(layout).toMatch(/\[\{index\}\]/);
    expect(layout).toMatch(/text-\[var\(--color-faint\)\]/);
    // Desktop nav is a sticky bottom bar (not a left rail) that collapses to index markers.
    expect(layout).toMatch(/aria-label="Primary"[\s\S]{0,300}sticky bottom-0[^"]*hidden[^"]*lg:block/);
    expect(layout).not.toMatch(/sticky top-24|data-collapsed:w-14/);
    expect(layout).toMatch(/data-collapsed=\{navCollapsed \? 'true' : undefined\}/);
    // Horizontal links underline the active route; the mobile drawer keeps the left ink bar.
    expect(layout).toMatch(/orientation === 'horizontal' \? 'flex-row border-b-2' : 'border-l-2'/);
    expect(layout).toMatch(/aria-current=\{active \? 'page' : undefined\}/);
    // Same component powers the mobile drawer (single source of numbered links).
    const usages = layout.match(/<IndexNavLink/g) ?? [];
    expect(usages.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps a geometric sharp brand mark instead of a rounded logo tile', () => {
    expect(layout).toMatch(/viewBox="0 0 32 32"/);
    expect(layout).toMatch(/<polygon[^>]*fill="currentColor"/);
    expect(layout).toMatch(/<polyline[^>]*stroke="currentColor"/);
    expect(layout).not.toMatch(/rounded|border-radius/);
  });

  it('renders the confirmation count as a sharp square badge with the preserved test id', () => {
    expect(layout).toMatch(/data-testid=\{showTestId \? 'confirmations-badge' : undefined\}/);
    // No pill radius on the badge (geometry is enforced globally, but keep the intent local).
    expect(layout).toMatch(/bg-\[var\(--color-warning\)\][^"`]*text-\[var\(--color-ink-inverted\)\]/);
  });

  it('draws the bottom bar focus rings inset so the scrolling link list never clips them', () => {
    // `overflow-x-auto` makes the list a scroll container on both axes (overflow-y computes to
    // auto), and a scroll container clips anything painted outside it — including the global
    // 2px outset ring. The 4px padding keeps the inset ring off that clip edge.
    expect(layout).toMatch(/ul id="primary-nav-list" className="[^"]*\boverflow-x-auto\b[^"]*\bp-1\b"/);
    const styles = read('src/styles.css');
    // The override has to be unlayered: Tailwind utilities sit in `@layer utilities`, which
    // loses to the unlayered `*:focus-visible` rule whatever the specificity, so a
    // `focus-visible:-outline-offset-2` class on the links would silently do nothing.
    const unlayered = styles.replace(/@layer\s+\w+\s*\{[^{}]*\}/g, '');
    expect(unlayered).toMatch(/#primary-nav-list a:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/);
    // The 3px high-contrast ring stays inside the border band too.
    expect(unlayered).toMatch(
      /:root\[data-theme='high-contrast'\] #primary-nav-list a:focus-visible\s*\{[^}]*outline-offset:\s*-3px;/,
    );
    expect(layout).not.toMatch(/focus-visible:-outline-offset-2/);
    // The collapse toggle lives in the header's utility cluster, right after the shortcuts button
    // and before the account block, so it is outside the list and keeps the global outset ring.
    const list = layout.match(/<ul id="primary-nav-list"[\s\S]*?<\/ul>/)?.[0] ?? '';
    expect(list).not.toContain('nav-collapse-toggle');
    expect(bottomNav).toContain('ul id="primary-nav-list"');
    expect(bottomNav).not.toContain('nav-collapse-toggle');
    expect(header).toMatch(
      /ml-auto flex items-center gap-2 text-sm[\s\S]*?aria-label="Keyboard shortcuts \(press question mark\)"[\s\S]{0,900}data-testid="nav-collapse-toggle"[\s\S]{0,1200}\{me \? \(/,
    );
    expect(navToggle).toContain('type="button"');
  });

  it('makes the desktop bottom bar collapsible without losing accessible names or the pending badge', () => {
    // State persists in localStorage and survives reloads; storage failures degrade to in-memory.
    expect(layout).toMatch(/const NAV_COLLAPSED_KEY = 'curio\.nav\.collapsed'/);
    expect(layout).toMatch(/localStorage\.getItem\(NAV_COLLAPSED_KEY\) === '1'/);
    expect(layout).toMatch(/localStorage\.setItem\(NAV_COLLAPSED_KEY, collapsed \? '1' : '0'\)/);
    // Toggle exposes expanded state and controls the list; labels flip with the state.
    expect(navToggle).toContain('aria-expanded={!navCollapsed}');
    expect(navToggle).toContain('aria-controls="primary-nav-list"');
    expect(navToggle).toContain("aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}");
    expect(navToggle).toContain("title={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}");
    expect(navToggle).toContain('onClick={toggleNavCollapsed}');
    expect(layout).toMatch(/ul id="primary-nav-list"/);
    // Collapsed links keep their accessible name (sr-only label) and a non-text pending indicator.
    expect(layout).toMatch(/collapsed \? 'sr-only' : ''/);
    expect(layout).toMatch(/\(\$\{pendingCount\} pending\)/);
    expect(layout).toMatch(/collapsed=\{navCollapsed\}/);
    // The mobile drawer shares the link component but never collapses.
    const drawerCall = layout.match(/<MobileNavDrawer[\s\S]{0,200}\/>/)?.[0] ?? '';
    expect(drawerCall).not.toMatch(/collapsed=/);
    // Collapsing swaps the bar's height, so only colour transitions (theme, hover fills) are
    // real; they respect reduced motion, and nothing inert is left on the element.
    const navTag = layout.match(/<nav\b[^>]*?>/)?.[0] ?? '';
    expect(navTag).toContain('transition-colors duration-150 lg:block motion-reduce:transition-none');
    expect(navTag).not.toMatch(/\bgroup\b/);
    expect(navTag).not.toContain('transition-[height]');
    // The toggle reads as a bottom panel, not a left one, and names the action it performs.
    expect(navToggle).toMatch(
      /navCollapsed \? \(\s*<PanelBottomOpen className="h-4 w-4"[\s\S]*?\) : \(\s*<PanelBottomClose className="h-4 w-4"/,
    );
    expect(layout).not.toMatch(/PanelLeft(Open|Close)/);
    // The toggle is a 44x44 bordered header utility button shown from `lg` up only, i.e. exactly
    // where the bar is docked, so `aria-controls` never names a list that is not on the page.
    expect(navToggle).toContain(
      'hidden min-h-[44px] min-w-[44px] place-items-center border border-[var(--color-line)] font-mono text-xs text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] lg:grid',
    );
    // The bar itself is only the link list: no toggle, and no right-end wrapper left behind.
    expect(bottomNav).not.toContain('nav-collapse-toggle');
    expect(bottomNav).not.toContain('justify-end');
    expect(layout).not.toMatch(/ml-auto flex shrink-0 justify-end/);
    // Persistence runs in an effect keyed on the state, never inside the updater:
    // StrictMode double-invokes updaters, so a side effect there would write twice.
    expect(layout).toMatch(/useEffect\(\(\) => \{\s*writeNavCollapsed\(collapsed\);\s*\}, \[collapsed\]\)/);
    expect(layout).not.toMatch(/setCollapsed\(\(current\) => \{[^}]*writeNavCollapsed/);
  });

  it('pads the desktop scrollport so keyboard-focused targets clear the sticky bottom bar', () => {
    const styles = read('src/styles.css');
    // The bar only exists from Tailwind's `lg` breakpoint up and docks over the bottom of the
    // viewport (the root scroller), so the inset belongs on `html` inside that media query.
    expect(styles).toMatch(/@media \(min-width: 1024px\)\s*\{\s*html\s*\{[^}]*scroll-padding-bottom:\s*4rem;/);
    expect(styles.match(/scroll-padding-bottom/g)).toHaveLength(1);
  });

  it('shows the primary bottom nav and hamburger only to signed-in users', () => {
    expect(layout).toMatch(/const showPrimaryNav = me !== null;/);
    // Both the desktop bottom bar and the mobile hamburger/drawer are gated on the same flag.
    expect(layout).toMatch(/\{!isArtifactFullView && showPrimaryNav \? \(/);
    expect(layout).toMatch(/\{showPrimaryNav \? \(\s*<button[\s\S]{0,400}aria-label="Open navigation menu"/);
    expect(layout).toMatch(/\{showPrimaryNav \? \(\s*<MobileNavDrawer/);
    // The header's collapse toggle is gated on the same flag, so it can never point at a bar
    // that is not rendered.
    expect(header).toMatch(/\{showPrimaryNav \? \(\s*<button\b[^>]*\bdata-testid="nav-collapse-toggle"/);
    expect(navToggle).toContain('aria-controls="primary-nav-list"');
    // Anonymous visitors keep the Sign in action in the header.
    expect(layout).toMatch(/<Link[\s\S]{0,400}to="\/auth\/signin"[\s\S]{0,200}Sign in/);
  });

  it('keeps the branding banner as a monospace architectural bar', () => {
    expect(layout).toMatch(/data-branding-banner[\s\S]{0,220}font-mono text-xs uppercase tracking-wider/);
  });

  it('preserves the F6 region model and skip link', () => {
    expect(layout).toMatch(/event\.key !== 'F6'/);
    expect(layout).toMatch(/className="skip-link" href="#main-canvas"/);
    expect(layout).toMatch(/data-region="header"/);
    expect(layout).toMatch(/data-region="main"/);
    expect(layout).toMatch(/data-region="rail"/);
  });
});

describe('Review fixes: 403 hint, local sessions, SCIM revoke', () => {
  it('lets callers suppress the 403 artifact-removal hint and does so on the operator panel', () => {
    const errorPage = read('src/components/ErrorPage.tsx');
    // The hint defaults on (artifact routes rely on it for AC-8) and is gated on both conditions.
    expect(errorPage).toMatch(/showArtifactHint\?: boolean/);
    expect(errorPage).toMatch(/showArtifactHint = true/);
    expect(errorPage).toMatch(/status === 403 && showArtifactHint \? \(/);
    // The non-operator 403 is about a role, not a missing artifact.
    const admin = read('src/pages/AdminPage.tsx');
    expect(admin).toMatch(/<ErrorPage[\s\S]{0,400}showArtifactHint=\{false\}/);
  });

  it('keeps the synthetic current-local session listed and names the sessions list by its heading', () => {
    const settings = read('src/pages/SettingsPage.tsx');
    // `current-local` carries expires_at === now, so an expiry-only comparison drops it.
    expect(settings).toMatch(
      /!session\.revoked_at && \(session\.active \|\| session\.expires_at > now\)/,
    );
    expect(settings).toMatch(/<ul[^>]*aria-labelledby="sessions-heading"[^>]*data-testid="active-sessions-list"/);
  });

  it('guards the two-step SCIM revoke and reports list failures separately from mutations', () => {
    const admin = read('src/pages/AdminPage.tsx');
    // In-flight guard disables Confirm, Cancel, and the other Revoke triggers.
    expect(admin).toMatch(/revokingScimId !== null\) return;/);
    expect(admin).toMatch(/data-testid="scim-token-revoke-confirm"/);
    expect(admin.match(/disabled=\{revokingScimId !== null\}/g)?.length).toBeGreaterThanOrEqual(3);
    // Focus moves to Confirm when the inline prompt appears.
    expect(admin).toMatch(/if \(pendingRevokeScim\) scimRevokeConfirmRef\.current\?\.focus\(\)/);
    // Each row's Revoke button names its token.
    expect(admin).toMatch(/aria-label=\{`Revoke SCIM token \$\{token\.name\}`\}/);
    // The list refresh has its own error path and the full refresh clears the prompt.
    expect(admin).toMatch(/setScimTokensError\(/);
    expect(admin).toMatch(/data-testid="scim-token-list-error"/);
    expect(admin).toMatch(/const refresh = async \(\): Promise<void> => \{\s*\/\/[^\n]*\n\s*setPendingRevokeScim\(null\);/);
    expect(admin).not.toMatch(/api\.scimTokens\(\)\.catch/);
    // The subsection is a real heading.
    expect(admin).toMatch(/<h3 className="text-\[var\(--color-ink\)\]">SCIM 2\.0 provisioning<\/h3>/);
  });
});

describe('OpenCode component motifs', () => {
  it('styles the command palette as a terminal command bar', () => {
    const palette = read('src/components/CommandPalette.tsx');
    // Monospace group headers, 2px left ink bar on the active row, sharp keycaps.
    expect(palette).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
    expect(palette).toMatch(/gap-2 border-l-2 px-4 py-1\.5 text-sm/);
    expect(palette).toMatch(
      /'border-\[var\(--color-ink\)\] bg-\[var\(--color-surface-hover\)\] text-\[var\(--color-ink\)\]'/,
    );
    expect(palette).toMatch(/\n\s+↵\n/);
    expect(palette).toMatch(/\n\s+Esc\n/);
  });

  it('gives toasts a 2px semantic accent stripe and monospace titles', () => {
    const toasts = read('src/components/ToastProvider.tsx');
    expect(toasts).toMatch(/absolute inset-y-0 left-0 w-0\.5/);
    expect(toasts).toMatch(/font-mono text-sm text-\[var\(--color-ink\)\]/);
    expect(toasts).toMatch(/success: 'var\(--color-success\)'/);
    expect(toasts).toMatch(/warning: 'var\(--color-warning\)'/);
    expect(toasts).toMatch(/danger: 'var\(--color-danger\)'/);
  });

  it('joins the export format select and trigger into one split button', () => {
    const artifact = read('src/pages/ArtifactPage.tsx');
    expect(artifact).toMatch(/inline-flex items-stretch/);
    expect(artifact).toMatch(/border-r-0[\s\S]{0,160}?data-testid="export-format"/);
  });

  it('renders the operator KPI strip as four monospace metric cells', () => {
    const admin = read('src/pages/AdminPage.tsx');
    expect(admin).toMatch(/data-testid="kpi-strip"/);
    expect(admin).toMatch(/xl:grid-cols-4/);
    expect(admin).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
    expect(admin).toMatch(/font-mono text-xl text-\[var\(--color-ink\)\]/);
    // Active audit chip uses inverted ink.
    expect(admin).toMatch(/border-\[var\(--color-ink\)\] bg-\[var\(--color-ink\)\] font-medium text-\[var\(--color-ink-inverted\)\]/);
  });

  it('marks the active theme card with a 2px solid ink border', () => {
    expect(read('src/pages/SettingsPage.tsx')).toMatch(/border-2 border-\[var\(--color-ink\)\]/);
  });
});

describe('Phase 4 surfaces (M23-M29)', () => {
  const phase4Components = [
    'src/components/ProposalsDrawer.tsx',
    'src/components/ActivityDrawer.tsx',
    'src/components/DocumentOutline.tsx',
    'src/components/PresenceChips.tsx',
    'src/components/editors/SlashCommandMenu.tsx',
    'src/components/editors/SelectionToolbar.tsx',
  ];

  it('ships every new component without rounded geometry or drop shadows', () => {
    for (const file of phase4Components) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code, `${file} keeps 0px corners`).not.toMatch(/(?<![\w-])rounded(-[a-z0-9[\]-]+)?(?![\w-])/);
      expect(code, `${file} avoids drop shadows`).not.toMatch(/\bshadow-(sm|md|lg|xl|2xl)\b/);
    }
  });

  it('styles new chrome with hairline borders and monospace labels', () => {
    for (const file of phase4Components) {
      const source = read(file);
      expect(source, `${file} uses hairline borders`).toMatch(/border-\[var\(--color-line(-strong)?\)\]/);
    }
    // Drawers and the outline label their chrome in monospace.
    for (const file of ['src/components/ProposalsDrawer.tsx', 'src/components/ActivityDrawer.tsx', 'src/components/DocumentOutline.tsx']) {
      expect(read(file), `${file} uses monospace chrome`).toMatch(/font-mono/);
    }
  });

  it('keeps dialog semantics, live regions, and Escape dismissal on the new drawers', () => {
    for (const file of ['src/components/ProposalsDrawer.tsx', 'src/components/ActivityDrawer.tsx']) {
      const source = read(file);
      expect(source, `${file} is a modal dialog`).toMatch(/<Dialog\.Content[\s\S]*aria-describedby/);
      expect(source, `${file} names its close control`).toMatch(/aria-label="Close [a-z ]+drawer"/);
    }
    // The outline marks the active section and the follow banner announces politely.
    expect(read('src/components/DocumentOutline.tsx')).toMatch(/aria-current=/);
    expect(read('src/components/PresenceChips.tsx')).toMatch(/aria-live="polite"/);
    // Slash menu is a listbox; the bubble toolbar is a toolbar.
    expect(read('src/components/editors/SlashCommandMenu.tsx')).toMatch(/role="listbox"/);
    expect(read('src/components/editors/SelectionToolbar.tsx')).toMatch(/role="toolbar"/);
  });

  it('gives Phase 4 controls a 44px mobile touch-target floor', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/@media \(max-width: 640px\)[\s\S]*\[data-touch-target\][\s\S]*min-height: 44px/);
    for (const file of [
      'src/components/PresenceChips.tsx',
      'src/components/DocumentOutline.tsx',
      'src/components/ProposalsDrawer.tsx',
      'src/components/ActivityDrawer.tsx',
      'src/components/editors/SlashCommandMenu.tsx',
      'src/components/editors/SelectionToolbar.tsx',
    ]) {
      expect(read(file), `${file} marks touch targets`).toMatch(/data-touch-target/);
    }
  });

  it('labels callouts and toggles with the shared 2px semantic bar styling', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/blockquote\[data-callout\][\s\S]*border-radius: 0/);
    expect(styles).toMatch(/\.curio-toggle\s*\{[^}]*border-left-width: 2px/);
    // Callout kinds map to achromatic surfaces with semantic left bars only.
    expect(read('src/lib/callouts.ts')).toMatch(/border-l-2 border-l-\[var\(--color-(info|warning|danger|success)\)\]/);
  });

  it('never uses native browser <select> dropdowns anywhere in the UI (use CurioSelect)', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles.filter((entry) => /\.tsx$/.test(entry))) {
      const source = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      if (/<select\b/.test(source)) offenders.push(file);
    }
    expect(offenders, 'Use CurioSelect instead of native <select> elements').toEqual([]);
  });

  it('never uses native browser confirm/alert/prompt popups', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles.filter((entry) => /\.tsx?$/.test(entry))) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const match of code.matchAll(/\b(?:window\.)?(confirm|alert|prompt)\s*\(/g)) {
        offenders.push(`${file}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
