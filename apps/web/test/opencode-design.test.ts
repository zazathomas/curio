import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { avatarInitials, avatarTone } from '../src/components/ui/Avatar';

/**
 * Refined design language verification (Curio app chrome).
 *
 * These are source-level invariants for the restyle, complementing the WCAG contrast
 * checks in `theme-contrast.test.ts`. They fail if a future change reintroduces blue
 * text on a blue fill, recolors destructive actions, flattens every control back to
 * square, or loads an external font/icon CDN — i.e. the exact regressions a visual
 * review would otherwise have to catch. Behavioral, accessibility and offline guards
 * are preserved alongside the visual ones.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

const sourceFiles = globSync('src/**/*.{ts,tsx,css}', { cwd: webRoot }).filter((file) => !file.endsWith('.test.ts'));
const styleFiles = globSync('public/**/*.{js,css,html}', { cwd: webRoot });

/** The app chrome files this task owns and restyled to the Refined primary family. */
const PRIMARY_FILES = ['src/pages/SettingsPage.tsx', 'src/components/NewArtifactModal.tsx'] as const;

describe('Refined primary actions', () => {
  it('fills primary actions with --color-primary and labels them with --color-on-primary', () => {
    for (const file of PRIMARY_FILES) {
      const text = read(file);
      expect(text, `${file} uses the Refined primary fill`).toMatch(/bg-\[var\(--color-primary\)\]/);
      // Every primary fill is paired with on-primary text on the same class string.
      for (const match of text.matchAll(/className=(?:"|\{`)([^"`]*)bg-\[var\(--color-primary\)\]([^"`]*)/g)) {
        const classes = `${match[1] ?? ''}${match[2] ?? ''}`;
        expect(classes, `unpaired primary fill in ${file}`).toContain('text-[var(--color-on-primary)]');
      }
    }
  });

  it('never uses the accent blue as a primary fill (links and focus rings only)', () => {
    const offenders = sourceFiles.filter((file) => /bg-\[var\(--color-accent\)\]/.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('keeps destructive actions on the danger tokens, never the primary blue', () => {
    const settings = read('src/pages/SettingsPage.tsx');
    expect(settings).toMatch(
      /DANGER_BUTTON_CLASS =\s*'border border-\[var\(--color-danger\)\] bg-\[var\(--color-danger\)\][^']*text-\[var\(--color-danger-ink\)\]/,
    );
    const dangerClass = settings.match(/DANGER_BUTTON_CLASS =\s*'([^']*)'/)?.[1] ?? '';
    expect(dangerClass).not.toContain('color-primary');
    expect(dangerClass).not.toContain('color-accent');
  });
});

describe('Refined geometry', () => {
  it('draws 4px controls and 7px cards from the shared stylesheet', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/--radius-control:\s*4px/);
    expect(styles).toMatch(/--radius-card:\s*7px/);
    // Controls inherit the shared radius from the base layer; utility overrides still win.
    expect(styles).toMatch(/@layer base\s*\{[\s\S]*?button,[\s\S]*?border-radius:\s*var\(--radius-control\)/);
    expect(styles).toMatch(/\.curio-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    // No global square-corner reset survives to flatten every control.
    expect(styles).not.toMatch(/\*::before[\s\S]{0,80}border-radius:\s*0;/);
  });

  it('applies the shared card and control surfaces in the owned chrome', () => {
    expect(read('src/pages/SettingsPage.tsx')).toMatch(/curio-card border border-\[var\(--color-line\)\]/);
    expect(read('src/components/CommandPalette.tsx')).toMatch(/curio-card curio-overlay-shadow/);
    expect(read('src/components/NewArtifactModal.tsx')).toMatch(/curio-card curio-overlay-shadow/);
  });

  it('keeps elevation restrained to floating overlays', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/\.curio-overlay-shadow\s*\{[^}]*border-radius:\s*var\(--radius-card\)[^}]*box-shadow:/);
    // No Tailwind shadow utilities on flat surfaces (cards, headers, tables).
    for (const file of sourceFiles) {
      expect(read(file), file).not.toMatch(/\bshadow-(sm|md|lg|xl|2xl)\b/);
    }
  });
});

describe('Refined typography', () => {
  it('uses semibold sans headings with tight tracking', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-family:\s*var\(--font-sans\)/,
    );
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-weight:\s*650/,
    );
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*letter-spacing:\s*-0\.04em;[^}]*line-height:\s*1\.1/,
    );
    // Artifact-authored content keeps its own document typography inside the editor.
    expect(styles).toMatch(/:not\(\.prose h1, \.prose h2, \.prose h3\)/);
  });

  it('keeps technical metadata monospace with tabular figures', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(read('src/components/CommandPalette.tsx')).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
  });

  it('does not hard-code monospace page titles in the owned chrome', () => {
    expect(read('src/pages/SettingsPage.tsx')).not.toMatch(/<h1[^>]*font-mono/);
    expect(read('src/components/NewArtifactModal.tsx')).not.toMatch(/<Dialog\.Title[^>]*font-mono/);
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
    // The pre-paint boot script stays a same-origin static asset with no imports.
    expect(read('public/theme-boot.js')).not.toMatch(/\bimport\b|\bfetch\s*\(/);
  });
});

describe('Refined design system', () => {
  it('derives a stable avatar tone and initials from the person', () => {
    const backgrounds = ['#c8e8ee', '#f8cebd', '#d6d6f3', '#d4ecbd', '#f2dca1'];
    const inks = ['#234a58', '#692e16', '#453a74', '#335527', '#503506'];
    for (const seed of ['ada@example.com', 'grace@example.com', 'linus@example.com', '', 'Ada Lovelace']) {
      const tone = avatarTone(seed);
      expect(avatarTone(seed), `${seed || 'empty'} is deterministic`).toEqual(tone);
      expect(backgrounds).toContain(tone.background);
      expect(inks).toContain(tone.color);
    }
    // Email matching is case- and whitespace-insensitive, like every other identity lookup.
    expect(avatarTone('ada@example.com')).toEqual(avatarTone('  ADA@example.com '));

    expect(avatarInitials('Ada Lovelace')).toBe('AL');
    expect(avatarInitials('', 'grace@example.com')).toBe('GR');
    expect(avatarInitials('   ')).toBe('?');
  });

  it('ships the shared primitives as typed, token-based components', () => {
    const index = read('src/components/ui/index.ts');
    for (const name of ['Avatar', 'StatusPill', 'SegmentedSwitch', 'SearchBox', 'useSlashFocus']) {
      expect(index, `ui/index.ts exports ${name}`).toContain(name);
    }

    const avatar = read('src/components/ui/Avatar.tsx');
    expect(avatar).toMatch(/aria-hidden="true"[\s\S]*title=\{name\}/);
    for (const pair of ['#c8e8ee', '#234a58', '#f8cebd', '#692e16', '#d6d6f3', '#453a74', '#d4ecbd', '#335527', '#f2dca1', '#503506']) {
      expect(avatar, `avatar palette keeps ${pair}`).toContain(pair);
    }

    const status = read('src/components/ui/StatusPill.tsx');
    for (const icon of ['GitPullRequest', 'Check', 'X']) expect(status, `status icon ${icon}`).toContain(icon);
    for (const label of ['Review', 'Merged', 'Declined']) expect(status, `status label ${label}`).toContain(label);

    const segmented = read('src/components/ui/SegmentedSwitch.tsx');
    expect(segmented).toMatch(/role="group" aria-label=\{label\}/);
    expect(segmented).toMatch(/aria-pressed=\{value === optionValue\}/);

    const search = read('src/components/ui/SearchBox.tsx');
    expect(search).toMatch(/aria-label="Clear search"/);
    expect(search).toMatch(/<kbd aria-hidden="true">\/</);
    expect(search).toMatch(/event\.key === 'Escape'[\s\S]{0,80}onChange\(''\)/);
    expect(search).toMatch(/value \? \(/);

    const slash = read('src/components/ui/useSlashFocus.ts');
    expect(slash).toMatch(/event\.key !== '\/'/);
    expect(slash).toMatch(/tag === 'INPUT' \|\| tag === 'TEXTAREA'/);
    expect(slash).toMatch(/isContentEditable/);
    expect(slash).toMatch(/event\.metaKey \|\| event\.ctrlKey \|\| event\.altKey/);
  });

  it('splits the shared stylesheets by owner without duplicating rules', () => {
    const review = read('src/components/review.css');
    const share = read('src/components/share.css');
    const comments = read('src/components/comments.css');

    // Each owned rule block is declared exactly once in its new file.
    const definitions = [
      [review, '.rs-drawer'],
      [share, '.rs-share'],
      [comments, '.curio-chat-card'],
    ] as const;
    for (const [text, selector] of definitions) {
      const pattern = new RegExp(`(?:^|\\n)${selector.replace('.', '\\.')}\\s*\\{`, 'g');
      expect(text.match(pattern)?.length, `${selector} is defined once`).toBe(1);
    }
    // The split is clean: review rules do not leak into the share sheet and vice versa.
    expect(review).not.toMatch(/^\.rs-share[\s{,]/m);
    expect(share).not.toMatch(/^\.rs-drawer[\s{,]/m);
    // The chat card rules moved out of the global sheet entirely.
    expect(read('src/styles.css')).not.toContain('.curio-chat-');

    // No source still imports the deleted combined file.
    for (const file of sourceFiles) {
      expect(read(file), `${file} no longer imports review-share.css`).not.toContain('review-share.css');
    }

    // The imports moved with the rules.
    expect(read('src/components/CommentRail.tsx')).toContain("import './comments.css'");
    expect(read('src/components/ProposalsDrawer.tsx')).toContain("import './review.css'");
    const shareDialog = read('src/components/ShareDialog.tsx');
    expect(shareDialog).toContain("import './review.css'");
    expect(shareDialog).toContain("import './share.css'");
  });
});

describe('Refined shell', () => {
  it('paints the navigation rail from the rail token instead of canvas white', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/\[data-app-nav\]\s*\{[^}]*background:\s*var\(--color-rail\)/);
    // The rail keeps a square, full-height frame (it is chrome, not a card).
    expect(styles).toMatch(/\[data-app-nav\]\s*\{[^}]*border-radius:\s*0/);
  });

  it('preserves the F6 region model and skip link in the shell', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toMatch(/event\.key !== 'F6'/);
    expect(layout).toMatch(/className="skip-link" href="#main-canvas"/);
    expect(layout).toMatch(/data-region="header"/);
    expect(layout).toMatch(/data-region="main"/);
    expect(layout).toMatch(/data-region="rail"/);
  });

  it('keeps the mobile rail drawer and desktop rail sharing grouped icon links', () => {
    const layout = read('src/components/Layout.tsx');
    const usages = layout.match(/<IndexNavLink/g) ?? [];
    expect(usages.length).toBeGreaterThanOrEqual(2);
    // One icon + group model feeds both the desktop rail and the mobile drawer.
    expect(layout).toMatch(/const NAV_ICON: Record<string, LucideIcon>/);
    expect(layout).toMatch(/const NAV_GROUP: Record<string, string> = \{\s*'\/': 'Library'/);
    expect(layout).toMatch(/aria-current=\{active \? 'page' : undefined\}/);
    // The active destination owns the borderless soft blue fill, never the primary action fill.
    expect(layout).toMatch(/active\s*\? 'border-transparent bg-\[var\(--color-rail-active\)\] font-medium text-\[var\(--color-accent\)\]'/);
  });

  it('draws the one cool library rail at ~195px and ~66px collapsed', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toMatch(/w-\[195px\][^"]*data-collapsed:w-\[66px\]/);
    expect(layout).toMatch(/data-testid="primary-nav-rail"/);
    expect(layout).toMatch(/data-testid="nav-rail-extras"/);
    // The mono brand mark and account context live in the shell chrome.
    expect(layout).toMatch(/font-mono text-\[15px\] tracking-tight/);
    expect(layout).toMatch(/data-testid="nav-account"/);
  });
});

describe('Refined library', () => {
  const gallery = read('src/pages/GalleryPage.tsx');
  const libraryCss = read('src/pages/library.css');

  it('combines navigation and folders in the rail and keeps folders behind a small-screen control', () => {
    expect(gallery).toContain('useNavRailExtras');
    expect(gallery).toMatch(/createPortal\([\s\S]{0,240}navRailExtras\.target/);
    expect(gallery).toMatch(/data-testid="library-folders-toggle"/);
    expect(gallery).toMatch(/data-testid="library-folder-drawer"/);
    expect(gallery).toContain('aria-haspopup="dialog"');
    // Folder operations stay reachable in both placements (one shared tree).
    expect(gallery.match(/<FolderTree/g)?.length).toBe(1);
    expect(gallery).toMatch(/onCreateFolder=\{\(parentId, name\) => createFolder\(parentId \?\? null, name\)\}/);
  });

  it('puts the breadcrumb, title and finder ahead of filters, count and Create', () => {
    const breadcrumb = gallery.indexOf('data-testid="library-breadcrumb"');
    const title = gallery.indexOf('className="library-title"');
    const search = gallery.indexOf('id="gallery-search"');
    const count = gallery.indexOf('data-testid="library-count"');
    const filters = gallery.indexOf('data-testid="gallery-filters-toggle"');
    const create = gallery.indexOf('data-testid="library-create"');
    const setup = gallery.indexOf("'Hide guide' : 'Getting started'");
    expect(breadcrumb).toBeGreaterThan(-1);
    expect(breadcrumb).toBeLessThan(title);
    expect(title).toBeLessThan(search);
    expect(search).toBeLessThan(count);
    expect(count).toBeLessThan(filters);
    expect(filters).toBeLessThan(create);
    expect(create).toBeLessThan(setup);
    // The search input keeps its id and accessible name for deep links and shortcuts.
    expect(gallery).toMatch(/<label className="sr-only" htmlFor="gallery-search">\s*Search artifacts\s*<\/label>/);
  });

  it('renders the 3/2/1 grid with 17px gaps and 7px paper cards', () => {
    expect(libraryCss).toMatch(/--library-gap:\s*17px/);
    expect(libraryCss).toMatch(/\n\.library-page \.curio-gallery-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,/);
    expect(libraryCss).toMatch(/@media \(width <= 1130px\)[\s\S]{0,220}grid-template-columns:\s*repeat\(2,/);
    expect(libraryCss).toMatch(/@media \(width <= 540px\)[\s\S]{0,220}grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(gallery).toMatch(/<ul className="curio-gallery-grid" data-testid="library-grid">/);
    expect(gallery).toMatch(/className=\{`filecard curio-lift/);
    expect(libraryCss).toMatch(/\.filecard\s*\{[^}]*border-radius:\s*var\(--radius-card\);[^}]*background:\s*var\(--color-surface\)/);
  });

  it('paints 2.12:1 decorative type artwork from summary metadata only', () => {
    expect(libraryCss).toMatch(/\.library-artwork\s*\{[^}]*aspect-ratio:\s*2\.12 \/ 1/);
    expect(libraryCss).toMatch(/\.library-artwork\[data-artwork-variant='markdown'\]/);
    expect(libraryCss).toMatch(/\.library-artwork\[data-artwork-variant='csv'\]/);
    const artwork = read('src/components/LibraryArtwork.tsx');
    expect(artwork).toContain("data-artwork-variant={spec.variant}");
    expect(artwork).toMatch(/aria-hidden="true"/);
    // Summary input only: no body fetch, no artifact content request.
    expect(artwork).not.toMatch(/\bfetch\s*\(|\bapi\.[a-zA-Z]/);
    expect(artwork).not.toMatch(/ArtifactView|VersionView/);
    expect(artwork).toMatch(/Pick<ArtifactSummary, 'type' \| 'title'>/);
  });

  it('keeps 16px card titles at 650, the star, and real summary metadata', () => {
    expect(libraryCss).toMatch(/\.filecard-name\s*\{[^}]*font-size:\s*16px;[^}]*font-weight:\s*650/);
    const card = gallery.slice(gallery.indexOf('function ArtifactCard('), gallery.indexOf('function ArtifactTable('));
    expect(card).toContain('aria-label={artifact.starred ? `Unstar ${artifact.title}` : `Star ${artifact.title}`}');
    expect(card).toMatch(/v\{artifact\.current_version\}/);
    expect(card).toContain('formatRelative(artifact.updated_at)');
    expect(card).toContain('artifact.owner_email');
  });

  it('carries folder context into the list rows and preserves DnD and bulk actions', () => {
    const table = gallery.slice(gallery.indexOf('function ArtifactList('));
    expect(table).toMatch(/data-testid="gallery-table"/);
    expect(table).toMatch(/className={`fileRow/);
    expect(table).toContain('data-testid="artifact-folder-badge"');
    expect(table).toContain('ARTIFACT_DRAG_MIME');
    expect(gallery).toContain('<BulkActionBar');
    expect(libraryCss).toMatch(/\.fileRow\s*\{[^}]*display:\s*flex/);
  });
});

describe('Refined console (Settings + Operator)', () => {
  const consoleCss = read('src/pages/console.css');
  const settings = read('src/pages/SettingsPage.tsx');
  const admin = read('src/pages/AdminPage.tsx');
  const jumpNav = read('src/components/SectionJumpNav.tsx');
  const groupsManager = read('src/components/GroupsManager.tsx');

  it('ships one shared console stylesheet for both pages', () => {
    expect(settings).toContain("import './console.css'");
    expect(admin).toContain("import './console.css'");
    // The shell, header, card, KPI and jump-nav primitives live in that one file.
    for (const selector of ['.console-page', '.console-head', '.console-card', '.console-kpi', '.console-jump-link']) {
      expect(consoleCss, `${selector} is defined`).toContain(`${selector} {`);
    }
    // Header parity with the library: 34px, 650, tight tracking, muted lead copy.
    expect(consoleCss).toMatch(/\.console-head \.console-title\s*\{[^}]*font-size:\s*34px/);
    expect(consoleCss).toMatch(/\.console-head \.console-title\s*\{[^}]*font-weight:\s*650/);
    expect(consoleCss).toMatch(/\.console-head \.console-title\s*\{[^}]*letter-spacing:\s*-0\.035em/);
    expect(consoleCss).toMatch(/\.console-lead\s*\{[^}]*color:\s*var\(--color-muted\)/);
    // Cards are the 7px Refined surface, not square hairline boxes.
    expect(consoleCss).toMatch(/\.console-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    expect(consoleCss).toMatch(/\.console-kpi\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    expect(consoleCss).toMatch(/\.console-card-head\s*\{[^}]*border-bottom:\s*1px solid var\(--color-line\)/);
    // The KPI metric is tabular and the status/progress accents ride the primary token.
    expect(consoleCss).toMatch(/\.console-kpi-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
    expect(consoleCss).toMatch(/\.console-progress-fill\s*\{[^}]*background:\s*var\(--color-primary\)/);
    expect(consoleCss).toMatch(/\.console-jump-link\.is-active\s*\{[^}]*background:\s*var\(--color-tint\)/);
    // Narrow viewports scroll the tabs sideways instead of stacking them.
    expect(consoleCss).toMatch(/@media \(width <= 720px\)[\s\S]{0,400}flex-wrap:\s*nowrap[\s\S]{0,200}overflow-x:\s*auto/);
  });

  it('gives Settings the library header hierarchy without losing its testids and tokens', () => {
    expect(settings).toMatch(/<div className="console-page">/);
    expect(settings).toMatch(/className="console-head"/);
    expect(settings).toMatch(/data-testid="settings-breadcrumb"/);
    expect(settings).toMatch(/<span aria-current="page">Settings<\/span>/);
    expect(settings).toMatch(/<h1 className="console-title">Settings<\/h1>/);
    expect(settings).toMatch(/className="console-card curio-card border border-\[var\(--color-line\)\]/);
    expect(settings).toMatch(/className="console-option-grid"/);
    expect(settings).toMatch(/console-option\$\{themePreference === option\.value \? ' is-selected' : ''\}/);
    // Every preserved section id/testid still reaches SettingsSection.
    expect(settings).toMatch(/testId="appearance-section"/);
    expect(settings).toMatch(/testId="connected-agents-section"/);
    expect(settings).toMatch(/data-testid="active-sessions-list"/);
    expect(settings).toMatch(/anchorOffset > 0 \? \{ scrollMarginTop: anchorOffset \}/);
  });

  it('renders every Operator section and KPI on the Refined card surface', () => {
    expect(admin).toMatch(/<div className="console-page">/);
    expect(admin).toMatch(/<h1 className="console-title">Operator panel<\/h1>/);
    expect(admin).not.toMatch(/<h1[^>]*font-mono/);
    expect(admin).toMatch(/data-testid="operator-breadcrumb"|data-testid="admin-breadcrumb"/);
    // Jump-nav ids are unchanged: policies/offboarding/retention/groups/connectors/storage/audit.
    for (const section of ['policies', 'offboarding', 'retention', 'groups', 'connectors', 'storage', 'audit']) {
      expect(admin, `#${section}-heading stays the anchor`).toContain(`id="${section}-heading"`);
    }
    // Seven operator sections (plus the KPI cards) use the 7px card surface.
    expect(admin.match(/className="console-card curio-card"/g)?.length).toBeGreaterThanOrEqual(7);
    expect(admin).toMatch(/className="console-kpi-grid"/);
    expect(admin).toMatch(/className="console-kpi curio-card"/);
    expect(admin).toMatch(/className="console-card-title scroll-mt-28"/);
    expect(admin).toMatch(/className="console-progress"/);
    // The embedded manager and its rows are console surfaces too.
    expect(groupsManager).toMatch(/className="console-subcard curio-card"/);
    expect(groupsManager).toMatch(/className="console-input console-input-search text-sm"/);
    expect(groupsManager).toMatch(/className="console-list mt-2 text-xs"/);
    // No square inverted-ink filter tabs remain in the embedded manager.
    expect(groupsManager).not.toContain('bg-[var(--color-ink)]');
  });

  it('keeps the jump nav a real anchor list with Refined pill styling', () => {
    for (const preserved of [
      'data-testid="section-jump-nav"',
      'data-testid={`section-jump-nav-${item.id}`}',
      'href={`#${item.id}`}',
      "aria-current={active ? 'location' : undefined}",
      'data-touch-target',
      'window.scrollTo({ top, behavior: reduceMotion ? auto : smooth })',
    ]) {
      expect(jumpNav, `${preserved} is preserved`).toContain(preserved.replace('reduceMotion ? auto : smooth', "reduceMotion ? 'auto' : 'smooth'"));
    }
    expect(jumpNav).toMatch(/className={`console-jump/);
    expect(jumpNav).toMatch(/console-jump-link\$\{active \? ' is-active' : ''\}/);
    expect(jumpNav).not.toContain('bg-[var(--color-ink)]');
    // Sticky height measurement still drives both the bar and the section anchors.
    expect(jumpNav).toContain('headerHeight + (navRef.current?.offsetHeight ?? 0)');
  });

  it('keeps 44px coarse-pointer targets for console controls', () => {
    const touch = read('src/touch.css');
    expect(touch).toMatch(/\.console-page :is\(button, \[role='button'\]\)/);
    expect(touch).toMatch(/, \.console-input\) \{\s*min-height: var\(--touch-size\)/);
  });
});

describe('Behavioral + accessibility guards', () => {
  it('styles the command palette as a keyboard-first ARIA combobox', () => {
    const palette = read('src/components/CommandPalette.tsx');
    expect(palette).toMatch(/role="combobox"/);
    expect(palette).toMatch(/role="listbox"/);
    expect(palette).toMatch(/role="option"/);
    expect(palette).toMatch(/aria-activedescendant=/);
    expect(palette).toMatch(/aria-selected=\{index === activeIndex\}/);
    // Text entry is labelled and the active row carries the Refined primary rail.
    expect(palette).toMatch(/aria-label="Search commands and artifacts"/);
    expect(palette).toMatch(/border-\[var\(--color-primary\)\] bg-\[var\(--color-tint\)\]/);
    expect(palette).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
  });

  it('keeps the new-artifact dialog a labelled modal form', () => {
    const modal = read('src/components/NewArtifactModal.tsx');
    expect(modal).toMatch(/<Dialog\.Content[\s\S]*aria-describedby=\{undefined\}/);
    expect(modal).toMatch(/<Dialog\.Title className="[^"]*">\s*New artifact/);
    expect(modal).toMatch(/<form[\s\S]*onSubmit=/);
    expect(modal).toMatch(/role="alert"/);
  });

  it('keeps the synthetic current-local session listed and names the sessions list by its heading', () => {
    const settings = read('src/pages/SettingsPage.tsx');
    // `current-local` carries expires_at === now, so an expiry-only comparison drops it.
    expect(settings).toMatch(/!session\.revoked_at && \(session\.active \|\| session\.expires_at > now\)/);
    expect(settings).toMatch(/<ul[^>]*aria-labelledby="sessions-heading"[^>]*data-testid="active-sessions-list"/);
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

describe('Phase 4 surfaces (nonvisual guards)', () => {
  it('keeps dialog semantics on the surviving drawers and the in-page review frame on the canvas', () => {
    // Activity is still a modal drawer.
    const activity = read('src/components/ActivityDrawer.tsx');
    expect(activity).toMatch(/<Dialog\.Content[\s\S]*aria-describedby/);
    expect(activity).toMatch(/aria-label="Close [a-z ]+drawer"/);
    // Review is an in-page view: no modal, a visible return control, and the canvas stays
    // mounted (hidden) underneath so opening it never reloads the sandboxed artifact.
    const review = read('src/components/ProposalsDrawer.tsx');
    expect(review).not.toContain('<Dialog.Content');
    expect(review).toMatch(/<div className="review-view" data-testid="proposals-drawer">/);
    expect(review).toContain('Back to artifact');
    const artifactPage = read('src/pages/ArtifactPage.tsx');
    expect(artifactPage).toMatch(/data-workspace-view=\{inPageView\}/);
    expect(artifactPage).toMatch(/className="workspace-reader"\s+data-hidden=\{inPageView \? 'true' : undefined\}/);
    expect(artifactPage).toMatch(/testId="view-artifact-button"/);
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
});

describe('Signed-out shell', () => {
  const layout = read('src/components/Layout.tsx');
  const header = layout.match(/<header\b[^>]*\bdata-app-header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? '';
  const navRail = layout.match(/<nav\b[^>]*\bdata-app-nav\b[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? '';
  const navToggle = layout.match(/<button\b[^>]*\bdata-testid="nav-collapse-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';

  it('shows the primary nav rail and hamburger only to signed-in users', () => {
    expect(layout).toMatch(/const showPrimaryNav = me !== null;/);
    // Both the desktop rail and the mobile hamburger/drawer are gated on the same flag.
    expect(layout).toMatch(/\{!isArtifactFullView && showPrimaryNav \? \(\s*<nav\b/);
    expect(layout).toMatch(/\{showPrimaryNav \? \(\s*<button[\s\S]{0,400}aria-label="Open navigation menu"/);
    expect(layout).toMatch(/\{showPrimaryNav \? \(\s*<MobileNavDrawer/);
    // The collapse toggle lives inside the rail, so the rail's guard gates it too: it can never
    // point at a list that is not rendered, and the header never carries it.
    expect(header).not.toContain('nav-collapse-toggle');
    expect(navRail).toContain('data-testid="nav-collapse-toggle"');
    expect(navToggle).toContain('aria-controls="primary-nav-list"');
    // Anonymous visitors keep the Sign in action in the header.
    expect(layout).toMatch(/<Link[\s\S]{0,400}to="\/auth\/signin"[\s\S]{0,200}Sign in/);
  });
});
