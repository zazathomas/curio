// Column labels injected into stacked (narrow-container) tables. renderDoc() sets
// --label-N on each <table> from its <thead>; an unset label resolves to `content: normal`.
const stackedLabels = Array.from({ length: 10 }, (_, i) => `.prose td:nth-child(${i + 1})::before{content:var(--label-${i + 1}) ": "}`).join('');

/*
 * Refined Curio design language tokens for the offline documentation artifact.
 *
 * Mirrors apps/web/src/styles.css, library.css, and console.css verbatim:
 *   - Light: cool paper #fbfcfe canvas, #ffffff surfaces, #f1f4f8 rail, #dce1e7 hairlines, #2358c9 primary
 *   - Dark: #0d1117 canvas, #141a21 surfaces, #11171e rail, #283341 hairlines, #5b8cff primary
 *   - High-Contrast: pure #ffffff/#000000 with >= 7:1 text and #0000ee actions
 *   - Local/system typography only (zero external font CDN requests — air-gap safe):
 *     Inter/system sans for UI and headings, monospace for wordmark, metadata, and code.
 *   - Geometry: 4px controls (--radius-control), 7px cards (--radius-card).
 */
export const css = `
:root{
  color-scheme:light dark;
  --font-sans:Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;
  --font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono','Courier New',monospace;
  --radius-control:4px;
  --radius-card:7px;
  --control-height:36px;
  --control-height-sm:30px;

  --color-canvas:#fbfcfe;
  --color-surface:#ffffff;
  --color-surface-weak:#f1f3f6;
  --color-surface-hover:#eaeff6;
  --color-surface-elevated:#f1f4f8;
  --color-toolbar:#f4f6fa;
  --color-rail:#f1f4f8;
  --color-rail-active:#dee9fd;
  --color-tint:#eaf1ff;

  --color-line:#dce1e7;
  --color-line-strong:#c6d0dc;

  --color-faint:#626c78;
  --color-muted:#5d6672;
  --color-ink-soft:#3a424c;
  --color-ink:#1a1f25;
  --color-ink-inverted:#ffffff;

  --color-accent:#254fb7;
  --color-accent-ink:#ffffff;
  --color-accent-soft:#eaf1ff;

  --color-primary:#2358c9;
  --color-primary-strong:#1c46a4;
  --color-primary-soft:#eaf1ff;
  --color-on-primary:#ffffff;

  --color-danger:#c92a2a;
  --color-danger-soft:#fdf0f0;
  --color-success:#0b6248;
  --color-success-soft:#d6f6e8;
  --color-warning:#9a5b00;
  --color-warning-soft:#fdf6ea;
  --color-info:#1c4ed8;
  --color-info-soft:#eef4ff;
  --color-important:#6d28d9;
  --color-important-soft:#f5f3ff;

  --color-code-bg:#1a1f25;
  --color-code-bar:#13181e;
  --color-code-line:#283341;
  --color-code-ink:#f7f9fc;
  --color-mark:#fff1a3;

  --grid-dot:rgba(26,31,37,0.06);
  --shadow-lift:0 7px 19px rgba(33,51,84,0.09);
  --shadow-card:0 10px 28px -12px rgba(16,24,40,0.16),0 2px 8px -2px rgba(16,24,40,0.08);
  --shadow-scroll:rgba(26,31,37,0.14);
  --scrollbar-thumb:#8a96a6;
  --scrollbar-track:var(--color-surface-weak);
  --focus-ring:#5085ee;
  accent-color:var(--color-primary);
}
:root:has(> head > meta[name="color-scheme"][content="dark"]){color-scheme:dark}
:root:has(> head > meta[name="color-scheme"][content="light"]){color-scheme:light}
:root[data-theme="light"]{color-scheme:light}

@media(prefers-color-scheme:dark){
  :root:not([data-theme]){
    --color-canvas:#0d1117;
    --color-surface:#141a21;
    --color-surface-weak:#1a222c;
    --color-surface-hover:#1e2833;
    --color-surface-elevated:#182028;
    --color-toolbar:#161d26;
    --color-rail:#11171e;
    --color-rail-active:#17253f;
    --color-tint:#17253f;

    --color-line:#283341;
    --color-line-strong:#3b4859;

    --color-faint:#97a3b2;
    --color-muted:#a9b4c2;
    --color-ink-soft:#cbd5e1;
    --color-ink:#eef3f9;
    --color-ink-inverted:#0d1117;

    --color-accent:#8fb0ff;
    --color-accent-ink:#0d1117;
    --color-accent-soft:#17253f;

    --color-primary:#5b8cff;
    --color-primary-strong:#7ba4ff;
    --color-primary-soft:#17253f;
    --color-on-primary:#0b1020;

    --color-danger:#ff6b6b;
    --color-danger-soft:#331513;
    --color-success:#7ee2a8;
    --color-success-soft:#10281c;
    --color-warning:#ff9f0a;
    --color-warning-soft:#33290f;
    --color-info:#8ab6ff;
    --color-info-soft:#17284a;
    --color-important:#c4b5fd;
    --color-important-soft:#261b47;

    --color-code-bg:#05080b;
    --color-code-bar:#0c1117;
    --color-code-line:#1f2937;
    --color-code-ink:#edf2f7;
    --color-mark:#5c4b00;

    --grid-dot:rgba(255,255,255,0.06);
    --shadow-lift:0 8px 24px rgba(0,0,0,0.44);
    --shadow-card:0 12px 32px -12px rgba(0,0,0,0.65),0 2px 8px -2px rgba(0,0,0,0.4);
    --shadow-scroll:rgba(0,0,0,0.55);
    --scrollbar-thumb:#64748b;
  }
}

:root[data-theme="dark"]{
  color-scheme:dark;
  --color-canvas:#0d1117;
  --color-surface:#141a21;
  --color-surface-weak:#1a222c;
  --color-surface-hover:#1e2833;
  --color-surface-elevated:#182028;
  --color-toolbar:#161d26;
  --color-rail:#11171e;
  --color-rail-active:#17253f;
  --color-tint:#17253f;

  --color-line:#283341;
  --color-line-strong:#3b4859;

  --color-faint:#97a3b2;
  --color-muted:#a9b4c2;
  --color-ink-soft:#cbd5e1;
  --color-ink:#eef3f9;
  --color-ink-inverted:#0d1117;

  --color-accent:#8fb0ff;
  --color-accent-ink:#0d1117;
  --color-accent-soft:#17253f;

  --color-primary:#5b8cff;
  --color-primary-strong:#7ba4ff;
  --color-primary-soft:#17253f;
  --color-on-primary:#0b1020;

  --color-danger:#ff6b6b;
  --color-danger-soft:#331513;
  --color-success:#7ee2a8;
  --color-success-soft:#10281c;
  --color-warning:#ff9f0a;
  --color-warning-soft:#33290f;
  --color-info:#8ab6ff;
  --color-info-soft:#17284a;
  --color-important:#c4b5fd;
  --color-important-soft:#261b47;

  --color-code-bg:#05080b;
  --color-code-bar:#0c1117;
  --color-code-line:#1f2937;
  --color-code-ink:#edf2f7;
  --color-mark:#5c4b00;

  --grid-dot:rgba(255,255,255,0.06);
  --shadow-lift:0 8px 24px rgba(0,0,0,0.44);
  --shadow-card:0 12px 32px -12px rgba(0,0,0,0.65),0 2px 8px -2px rgba(0,0,0,0.4);
  --shadow-scroll:rgba(0,0,0,0.55);
  --scrollbar-thumb:#64748b;
}

:root[data-theme="high-contrast"]{
  color-scheme:light;
  --color-canvas:#ffffff;
  --color-surface:#ffffff;
  --color-surface-weak:#f2f2f2;
  --color-surface-hover:#e5e5e5;
  --color-surface-elevated:#f2f2f2;
  --color-toolbar:#ffffff;
  --color-rail:#ffffff;
  --color-rail-active:#ffffff;
  --color-tint:#ffffff;

  --color-line:#000000;
  --color-line-strong:#000000;

  --color-faint:#000000;
  --color-muted:#000000;
  --color-ink-soft:#000000;
  --color-ink:#000000;
  --color-ink-inverted:#ffffff;

  --color-accent:#0000ee;
  --color-accent-ink:#ffffff;
  --color-accent-soft:#ffffff;

  --color-primary:#0000ee;
  --color-primary-strong:#0000cc;
  --color-primary-soft:#ffffff;
  --color-on-primary:#ffffff;

  --color-danger:#b00000;
  --color-danger-soft:#ffffff;
  --color-success:#006400;
  --color-success-soft:#ffffff;
  --color-warning:#7a4200;
  --color-warning-soft:#ffffff;
  --color-info:#0000ee;
  --color-info-soft:#ffffff;
  --color-important:#4b0082;
  --color-important-soft:#ffffff;

  --color-code-bg:#000000;
  --color-code-bar:#000000;
  --color-code-line:#ffffff;
  --color-code-ink:#ffffff;
  --color-mark:#ffff00;

  --grid-dot:transparent;
  --shadow-lift:0 0 0 1px #000000;
  --shadow-card:0 0 0 1px #000000;
  --shadow-scroll:rgba(0,0,0,0.28);
  --scrollbar-thumb:#000000;
  --focus-ring:#000000;
}

@layer reset{
  .docs-app,.docs-app :where(*,*::before,*::after){box-sizing:border-box}
  html,body{margin:0;padding:0;background:var(--color-canvas);color:var(--color-ink)}
}

.docs-app{
  position:relative;
  min-block-size:100vh;
  min-block-size:100dvh;
  background:var(--color-canvas);
  color:var(--color-ink);
  font-family:var(--font-sans);
  font-size:14.5px;
  line-height:1.55;
  letter-spacing:-0.01em;
  font-variant-numeric:tabular-nums;
  -webkit-font-smoothing:antialiased;
}

a{color:var(--color-accent);text-underline-offset:.18em}
.docs-app :where(a,button,input,summary,[tabindex]):focus-visible{outline:2.5px solid var(--focus-ring);outline-offset:2px}
.docs-app :where(button){font:inherit;color:inherit;cursor:pointer}
h1:focus,main:focus,.prose [tabindex="-1"]:focus{outline:none}
input{font:inherit}
h1,h2,h3{text-wrap:balance}

.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.muted{color:var(--color-muted)}

.skip-link{
  position:absolute;
  inset-block-start:-100%;
  inset-inline-start:1rem;
  z-index:100;
  padding:.55rem .9rem;
  border-radius:var(--radius-control);
  background:var(--color-primary);
  color:var(--color-on-primary);
  font:600 13px var(--font-sans);
  text-decoration:none;
}
.skip-link:focus-visible{inset-block-start:.6rem;outline-offset:2px}

/* ------------------------------------------------------------------ */
/* Shared Refined primitives                                           */
/* ------------------------------------------------------------------ */

.eyebrow{
  display:inline-flex;
  align-items:center;
  gap:6px;
  margin:0;
  font-family:var(--font-mono);
  font-weight:600;
  font-size:10.5px;
  line-height:1.45;
  letter-spacing:.12em;
  text-transform:uppercase;
  color:var(--color-muted);
}

.btn{
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:7px;
  min-block-size:var(--control-height);
  padding:7px 14px;
  border:1px solid transparent;
  border-radius:var(--radius-control);
  font-family:var(--font-sans);
  font-size:13px;
  font-weight:550;
  line-height:1.25;
  text-decoration:none;
  cursor:pointer;
  transition:background-color .16s ease,border-color .16s ease,color .16s ease,transform .16s ease;
}
.btn:active:not(:disabled){transform:translateY(1px)}
.btn svg{inline-size:16px;block-size:16px;flex:none}

.btn-primary{
  border-color:var(--color-primary);
  background:var(--color-primary);
  color:var(--color-on-primary);
}
.btn-primary:hover{
  background:var(--color-primary-strong);
  border-color:var(--color-primary-strong);
}

.btn-soft{
  border-color:var(--color-line);
  background:var(--color-surface);
  color:var(--color-ink);
}
.btn-soft:hover{
  border-color:var(--color-line-strong);
  background:var(--color-surface-weak);
}

.btn-ghost{
  background:transparent;
  color:var(--color-muted);
  padding:6px 10px;
}
.btn-ghost:hover{
  background:var(--color-surface-hover);
  color:var(--color-ink);
}

.btn-icon{
  inline-size:34px;
  block-size:34px;
  min-block-size:34px;
  padding:0;
}

.status-pill{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:4px 8px;
  border-radius:var(--radius-control);
  background:var(--color-tint);
  color:var(--color-accent);
  font-size:11.5px;
  font-weight:600;
  line-height:1.2;
}
.status-pill svg{inline-size:13px;block-size:13px;flex:none}
.status-pill--success{background:var(--color-success-soft);color:var(--color-success)}
:root[data-theme="high-contrast"] .status-pill{border:1px solid var(--color-line)}

.segmented{
  display:grid;
  grid-template-columns:repeat(4,1fr);
  gap:2px;
  padding:3px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-control);
  background:var(--color-surface-weak);
}
.segmented button{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  min-block-size:28px;
  padding:4px 6px;
  border:1px solid transparent;
  border-radius:var(--radius-control);
  background:transparent;
  color:var(--color-muted);
  transition:background-color .14s ease,color .14s ease,border-color .14s ease;
}
.segmented button:hover{color:var(--color-ink)}
.segmented button[aria-pressed="true"]{
  border-color:var(--color-line);
  background:var(--color-surface);
  color:var(--color-accent);
}
.segmented button svg{inline-size:14px;block-size:14px}

.curio-kbd{
  flex:none;
  padding:1px 6px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-control);
  background:var(--color-surface-weak);
  color:var(--color-muted);
  font:500 11px/17px var(--font-mono);
}

/* Custom thin scrollbars (with legacy fallback isolated behind @supports). */
.curio-scroll{
  scrollbar-width:thin;
  scrollbar-color:var(--scrollbar-thumb) var(--scrollbar-track);
}
@media(prefers-contrast:more){
  .curio-scroll{scrollbar-color:var(--color-ink) var(--color-surface-weak)}
}
@supports not (scrollbar-color:auto){
  .curio-scroll{scrollbar-width:auto}
  .curio-scroll::-webkit-scrollbar{width:8px;height:8px}
  .curio-scroll::-webkit-scrollbar-track{background:var(--scrollbar-track)}
  .curio-scroll::-webkit-scrollbar-thumb{background:var(--scrollbar-thumb);border-radius:4px}
}

/* ------------------------------------------------------------------ */
/* Brand lockup (matches apps/web/src/components/Layout.tsx)          */
/* ------------------------------------------------------------------ */

.brand{
  display:inline-flex;
  align-items:center;
  gap:8px;
  min-inline-size:0;
  color:var(--color-ink);
  text-decoration:none;
}
.brand-tile{
  display:grid;
  place-items:center;
  inline-size:31px;
  block-size:31px;
  flex:none;
  border-radius:var(--radius-control);
  background:var(--color-primary);
  color:var(--color-on-primary);
}
.brand-tile svg{inline-size:18px;block-size:18px}
.brand-word{
  font-family:var(--font-mono);
  font-size:21px;
  font-weight:720;
  line-height:1;
  letter-spacing:-0.075em;
  text-transform:lowercase;
  color:var(--color-ink);
}
.brand-tag{
  font-family:var(--font-mono);
  font-size:11px;
  font-weight:500;
  color:var(--color-muted);
  margin-inline-start:1px;
}

/* ------------------------------------------------------------------ */
/* App shell: Full-height desktop rail + compact mobile header/drawer */
/* ------------------------------------------------------------------ */

.shell{
  display:flex;
  align-items:stretch;
  min-block-size:100vh;
  min-block-size:100dvh;
}

.mobile-bar{display:none}

.rail{
  position:sticky;
  inset-block-start:0;
  flex:0 0 auto;
  inline-size:248px;
  block-size:100vh;
  block-size:100dvh;
  max-block-size:100dvh;
  display:flex;
  flex-direction:column;
  background:var(--color-rail);
  border-inline-end:1px solid var(--color-line);
  transition:inline-size 150ms ease;
}

.rail[data-collapsed="true"]{
  inline-size:66px;
}

.rail-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:20px 14px 12px;
  flex:none;
}

.rail[data-collapsed="true"] .rail-head{
  flex-direction:column;
  padding:16px 8px 10px;
  gap:10px;
}

.rail[data-collapsed="true"] .brand-word,
.rail[data-collapsed="true"] .brand-tag,
.rail[data-collapsed="true"] .rail-body-expanded,
.rail[data-collapsed="true"] .rail-foot-expanded{
  display:none;
}

.rail-collapsed-nav{
  display:none;
}
.rail[data-collapsed="true"] .rail-collapsed-nav{
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:6px;
  padding:8px;
  flex:1 1 auto;
}
.rail-collapsed-foot{display:none}
.rail[data-collapsed="true"] .rail-collapsed-foot{
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:6px;
  padding:10px 8px 14px;
  border-block-start:1px solid var(--color-line);
}

.rail-scroll{
  flex:1 1 auto;
  min-block-size:0;
  overflow-y:auto;
  overflow-x:hidden;
  padding:4px 12px 16px;
  container-type:scroll-state;
}

.rail-nav ul{list-style:none;margin:0;padding:0}
.rail-nav-group{margin-block-start:18px}
.rail-nav-group .eyebrow{
  display:block;
  margin:0 0 6px;
  padding-inline:10px;
  color:var(--color-faint);
}
.rail-nav-list{display:flex;flex-direction:column;gap:2px}
.rail-nav a{
  display:flex;
  align-items:center;
  gap:9px;
  min-block-size:34px;
  padding:6px 10px;
  border:1px solid transparent;
  border-radius:var(--radius-control);
  color:var(--color-ink-soft);
  text-decoration:none;
  font-size:13px;
  font-weight:450;
  line-height:1.3;
  transition:background-color .14s ease,color .14s ease;
}
.rail-nav a svg{inline-size:15px;block-size:15px;flex:none;opacity:.82}
.rail-nav a:hover{background:var(--color-surface-hover);color:var(--color-ink)}
.rail-nav a[aria-current="page"]{
  background:var(--color-rail-active);
  color:var(--color-accent);
  font-weight:580;
}
.rail-nav a[aria-current="page"] svg{opacity:1}
:root[data-theme="high-contrast"] .rail-nav a[aria-current="page"]{border-color:var(--color-line)}

.rail-foot{
  flex:none;
  border-block-start:1px solid var(--color-line);
  padding:12px 14px 14px;
  display:flex;
  flex-direction:column;
  gap:10px;
}

.theme-block{display:flex;flex-direction:column;gap:6px}
.theme-block-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.theme-mode-label{font-family:var(--font-mono);font-size:11px;color:var(--color-muted)}

.build-link{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:6px 8px;
  border-radius:var(--radius-control);
  color:var(--color-muted);
  font-family:var(--font-mono);
  font-size:11.5px;
  text-decoration:none;
  transition:background-color .14s ease,color .14s ease;
}
.build-link:hover{background:var(--color-surface-hover);color:var(--color-ink)}
.build-link-left{display:inline-flex;align-items:center;gap:6px}
.build-link-left svg{inline-size:14px;block-size:14px;flex:none}
.build-sha{color:var(--color-ink);font-weight:600}

/* ------------------------------------------------------------------ */
/* Main stage + Library/Console-style top crumb & finder bar          */
/* ------------------------------------------------------------------ */

.stage{
  flex:1 1 auto;
  min-inline-size:0;
  display:flex;
  flex-direction:column;
}

.main-stage{
  flex:1 1 auto;
  inline-size:100%;
  max-inline-size:74rem;
  margin-inline:auto;
  padding:clamp(20px,2.8vw,36px) clamp(18px,3.2vw,44px) 4rem;
  container:main / inline-size;
}

.stage-bar{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:12px 20px;
  margin-block-end:22px;
}

.crumb{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:6px;
  font-family:var(--font-mono);
  font-size:12px;
  line-height:1.4;
  color:var(--color-muted);
}
.crumb a{color:inherit;text-decoration:none}
.crumb a:hover{color:var(--color-ink);text-decoration:underline}
.crumb-sep{color:var(--color-faint);opacity:.7}
.crumb [aria-current="page"]{color:var(--color-ink-soft);font-weight:500}

.finder{
  display:flex;
  align-items:center;
  gap:8px;
  inline-size:280px;
  max-inline-size:100%;
  min-block-size:var(--control-height);
  padding:0 8px 0 11px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-control);
  background:var(--color-surface);
  color:var(--color-muted);
  transition:border-color .14s ease,box-shadow .14s ease;
}
.finder:hover{border-color:var(--color-line-strong)}
.finder:focus-within{border-color:var(--color-accent);box-shadow:0 0 0 2px var(--color-accent-soft)}
:root[data-theme="high-contrast"] .finder:focus-within{box-shadow:0 0 0 2px var(--color-ink)}
.finder label{display:flex;align-items:center;color:var(--color-muted)}
.finder label svg{inline-size:15px;block-size:15px}
.finder input{
  flex:1;
  min-inline-size:0;
  padding:6px 0;
  border:0;
  background:transparent;
  color:var(--color-ink);
  font-size:13px;
  outline:none;
}
.finder input::placeholder{color:var(--color-muted)}
.finder input::-webkit-search-cancel-button,.finder input::-webkit-search-decoration{-webkit-appearance:none;appearance:none}
.finder-clear{
  display:inline-grid;
  place-items:center;
  inline-size:24px;
  block-size:24px;
  padding:0;
  border:0;
  border-radius:var(--radius-control);
  background:transparent;
  color:var(--color-muted);
}
.finder-clear:hover{background:var(--color-surface-hover);color:var(--color-ink)}
.finder-clear[hidden]{display:none}
.finder-clear svg{inline-size:14px;block-size:14px}

/* ------------------------------------------------------------------ */
/* Home: Refined hero card + artifact preview mock + 3-col guide grid */
/* ------------------------------------------------------------------ */

.hero{
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  overflow:hidden;
}

.hero-top{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  padding:9px 18px;
  background:var(--color-toolbar);
  border-block-end:1px solid var(--color-line);
  font-family:var(--font-mono);
  font-size:11px;
  color:var(--color-muted);
}
.hero-top-meta{display:inline-flex;align-items:center;gap:8px}

.hero-grid{
  display:grid;
  grid-template-columns:minmax(0,1.28fr) minmax(0,1fr);
}

.hero-copy{
  padding:clamp(24px,3.6vw,44px);
  display:flex;
  flex-direction:column;
  align-items:flex-start;
  justify-content:center;
}

.hero-copy h1{
  margin:14px 0 12px;
  font-family:var(--font-sans);
  font-size:clamp(2rem,1.45rem + 1.8vw,2.65rem);
  font-weight:650;
  line-height:1.08;
  letter-spacing:-0.038em;
  color:var(--color-ink);
}

.hero-lead{
  margin:0 0 22px;
  max-inline-size:48ch;
  font-size:15px;
  line-height:1.6;
  color:var(--color-ink-soft);
  text-wrap:pretty;
}

.hero-actions{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:10px;
}

.hero-stage{
  display:grid;
  place-items:center;
  min-inline-size:0;
  min-block-size:14rem;
  padding:clamp(20px,3vw,32px);
  background-color:var(--color-surface-elevated);
  background-image:radial-gradient(var(--grid-dot) 1px,transparent 1px);
  background-size:16px 16px;
  border-inline-start:1px solid var(--color-line);
}

.preview-card{
  inline-size:min(100%,19.5rem);
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  box-shadow:var(--shadow-card);
  overflow:hidden;
}

.preview-bar{
  display:flex;
  align-items:center;
  gap:8px;
  padding:9px 12px;
  background:var(--color-toolbar);
  border-block-end:1px solid var(--color-line);
}
.preview-tile{
  display:grid;
  place-items:center;
  inline-size:20px;
  block-size:20px;
  border-radius:3px;
  background:var(--color-primary);
  color:var(--color-on-primary);
  flex:none;
}
.preview-tile svg{inline-size:12px;block-size:12px}
.preview-name{
  font-family:var(--font-mono);
  font-size:12px;
  font-weight:650;
  color:var(--color-ink);
  min-inline-size:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.preview-ver{
  margin-inline-start:auto;
  font-family:var(--font-mono);
  font-size:11px;
  color:var(--color-muted);
}

.preview-steps{
  list-style:none;
  margin:0;
  padding:6px 0;
}
.preview-steps li{
  display:flex;
  align-items:center;
  gap:10px;
  padding:8px 12px;
  font-size:12.5px;
}
.preview-steps li+li{border-block-start:1px solid var(--color-line)}
.preview-step-num{
  font-family:var(--font-mono);
  font-size:10.5px;
  font-weight:600;
  color:var(--color-accent);
  background:var(--color-tint);
  padding:2px 6px;
  border-radius:var(--radius-control);
}
.preview-step-title{font-weight:600;color:var(--color-ink)}
.preview-step-sub{margin-inline-start:auto;font-family:var(--font-mono);font-size:11px;color:var(--color-muted)}

.preview-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:8px 12px;
  background:var(--color-surface-weak);
  border-block-start:1px solid var(--color-line);
  font-family:var(--font-mono);
  font-size:10.5px;
  color:var(--color-muted);
}

.section-topline{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  margin-block:26px 14px;
  padding-block-start:18px;
  border-block-start:1px solid var(--color-line);
}
.section-topline-meta{
  display:flex;
  align-items:center;
  gap:10px;
}
.section-count{
  font-family:var(--font-mono);
  font-size:12px;
  color:var(--color-muted);
}
.section-link{
  display:inline-flex;
  align-items:center;
  gap:4px;
  font-size:12.5px;
  font-weight:550;
  color:var(--color-accent);
  text-decoration:none;
}
.section-link:hover{text-decoration:underline}
.section-link svg{inline-size:14px;block-size:14px}

.cards{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:16px;
  margin:0;
  padding:0;
  list-style:none;
}
.cards li{display:flex;min-inline-size:0}

.card{
  position:relative;
  flex:1;
  display:flex;
  flex-direction:column;
  gap:10px;
  padding:18px 20px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  transition:transform .2s ease,border-color .16s ease;
}
.card:hover{
  border-color:var(--color-line-strong);
  box-shadow:var(--shadow-lift);
  transform:translateY(-2px);
}
.card:has(a:focus-visible){
  border-color:var(--color-accent);
  outline:2.5px solid var(--focus-ring);
  outline-offset:2px;
}
.card:has(a:active){transform:translateY(0)}

.card-head{
  display:flex;
  align-items:center;
  gap:10px;
}
.card-icon{
  display:grid;
  place-items:center;
  inline-size:32px;
  block-size:32px;
  flex:none;
  border-radius:var(--radius-control);
  background:var(--color-tint);
  color:var(--color-accent);
}
:root[data-theme="high-contrast"] .card-icon{border:1px solid var(--color-line)}
.card-icon svg{inline-size:16px;block-size:16px}
.card-num{
  font-family:var(--font-mono);
  font-size:11px;
  font-weight:600;
  color:var(--color-faint);
}
.card-arrow{
  margin-inline-start:auto;
  color:var(--color-muted);
  transition:transform .16s ease,color .16s ease;
}
.card-arrow svg{inline-size:15px;block-size:15px;display:block}
.card:hover .card-arrow{color:var(--color-accent);transform:translate(2px,-2px)}

.card h2{
  margin:2px 0 0;
  font-family:var(--font-sans);
  font-size:15.5px;
  font-weight:650;
  line-height:1.25;
  letter-spacing:-0.02em;
  color:var(--color-ink);
}
.card h2 a{color:inherit;text-decoration:none}
.card h2 a::after{content:'';position:absolute;inset:0}
.card h2 a:focus-visible{outline:none}
.card p{
  margin:0;
  font-size:13.5px;
  line-height:1.52;
  color:var(--color-muted);
  text-wrap:pretty;
}

/* ------------------------------------------------------------------ */
/* Article layout + right sticky outline                              */
/* ------------------------------------------------------------------ */

.page-grid{
  display:grid;
  grid-template-columns:minmax(0,1fr) 13.5rem;
  grid-template-areas:"head toc" "body toc";
  column-gap:clamp(24px,3.5vw,44px);
  align-items:start;
}

.doc-head{
  grid-area:head;
  min-inline-size:0;
  padding-block-end:20px;
  margin-block-end:24px;
  border-block-end:1px solid var(--color-line);
}
.doc-head h1{
  margin:8px 0 10px;
  font-family:var(--font-sans);
  font-size:clamp(1.85rem,1.35rem + 1.4vw,2.35rem);
  font-weight:650;
  line-height:1.12;
  letter-spacing:-0.035em;
  color:var(--color-ink);
}
.lead{
  margin:0;
  max-inline-size:62ch;
  font-size:15px;
  line-height:1.6;
  color:var(--color-muted);
  text-wrap:pretty;
}
.archive{
  margin:14px 0 0;
  max-inline-size:66ch;
  padding:10px 13px;
  border:1px solid var(--color-line);
  border-inline-start:3px solid var(--color-line-strong);
  border-radius:var(--radius-control);
  background:var(--color-surface-weak);
  color:var(--color-ink-soft);
  font-size:13px;
  line-height:1.5;
}

.doc-body{grid-area:body;min-inline-size:0}

.toc{
  grid-area:toc;
  position:sticky;
  inset-block-start:24px;
  max-block-size:calc(100vh - 3rem);
  max-block-size:calc(100dvh - 3rem);
  overflow-y:auto;
  min-inline-size:0;
  padding-inline-start:14px;
  border-inline-start:1px solid var(--color-line);
  container-type:scroll-state;
}
.toc .eyebrow{margin-block-end:8px;padding-inline:8px;color:var(--color-faint)}
.toc ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:1px}
.toc a{
  display:block;
  padding:5px 8px;
  border-radius:var(--radius-control);
  border-inline-start:2px solid transparent;
  color:var(--color-muted);
  font-size:12.5px;
  line-height:1.38;
  text-decoration:none;
  overflow-wrap:anywhere;
  transition:background-color .14s ease,color .14s ease;
}
.toc a.subheading{padding-inline-start:18px;font-size:12px}
.toc a:hover{background:var(--color-surface-hover);color:var(--color-ink)}
.toc a[aria-current="true"]{
  border-inline-start-color:var(--color-accent);
  background:var(--color-rail-active);
  color:var(--color-accent);
  font-weight:580;
}
:root[data-theme="high-contrast"] .toc a[aria-current="true"]{outline:1px solid var(--color-line);outline-offset:-1px}
.toc-toggle{display:none}

/* ------------------------------------------------------------------ */
/* Prose typography, callouts, code snippets, tables, disclosures     */
/* ------------------------------------------------------------------ */

.prose{
  color:var(--color-ink-soft);
  font-size:15px;
  line-height:1.68;
  overflow-wrap:break-word;
}
.prose :is(p,ul,ol,blockquote,details,h2,h3,h4,h5,h6){max-inline-size:70ch}
.prose :is(a,code){overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4,.prose h5,.prose h6{
  color:var(--color-ink);
  font-family:var(--font-sans);
  font-weight:650;
  letter-spacing:-0.025em;
  line-height:1.25;
  margin-block:1.85em .55em;
  scroll-margin-block-start:1.25rem;
}
.prose h2{
  font-size:1.38em;
  padding-block-end:.38em;
  border-block-end:1px solid var(--color-line);
}
.prose h3{font-size:1.14em;letter-spacing:-0.018em}
.prose h4{font-size:1em}
.prose>h2:first-child,.prose>.doc-section:first-child>h2:first-child{margin-block-start:.2em}

.section-permalink{
  display:inline-grid;
  place-items:center;
  inline-size:1.5rem;
  block-size:1.5rem;
  margin-inline-start:.15em;
  border-radius:var(--radius-control);
  vertical-align:middle;
  color:var(--color-muted);
  opacity:0;
  text-decoration:none;
  transition:opacity .14s ease,color .14s ease,background-color .14s ease;
}
.section-permalink svg{inline-size:.9rem;block-size:.9rem}
.prose :is(h1,h2,h3,h4,h5,h6):hover .section-permalink,
.section-permalink:hover,
.section-permalink:focus-visible{
  opacity:1;
  color:var(--color-accent);
  background:var(--color-tint);
}
@media(hover:none){.section-permalink{opacity:.6}}

.prose p,.prose ul,.prose ol{margin-block:.75em}
.prose ul,.prose ol{padding-inline-start:1.45rem}
.prose li+li{margin-block-start:.3em}
.prose p{text-wrap:pretty}
.prose strong{color:var(--color-ink);font-weight:620}
.prose a{color:var(--color-accent);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2.5px}
.prose a:hover{color:var(--color-primary-strong)}

.prose :not(pre)>code{
  font-family:var(--font-mono);
  font-size:.86em;
  color:var(--color-ink);
  background:var(--color-surface-weak);
  border:1px solid var(--color-line);
  border-radius:var(--radius-control);
  padding:.08em .35em;
}

.prose kbd{
  font-family:var(--font-mono);
  font-size:.82em;
  color:var(--color-ink);
  background:var(--color-surface);
  border:1px solid var(--color-line-strong);
  border-block-end-width:2px;
  border-radius:var(--radius-control);
  padding:.06em .38em;
}

.prose blockquote{
  margin:1.15rem 0;
  padding:.65rem 1rem;
  border:1px solid var(--color-line);
  border-inline-start:3px solid var(--color-line-strong);
  border-radius:var(--radius-control);
  background:var(--color-surface-weak);
  color:var(--color-ink-soft);
}
.prose blockquote>:first-child{margin-block-start:0}
.prose blockquote>:last-child{margin-block-end:0}

.prose .alert{
  border-radius:var(--radius-card);
  border-inline-start-width:3px;
  padding:.75rem 1rem;
}
.prose .alert-title{
  margin:0 0 .3rem;
  font-family:var(--font-mono);
  font-size:11px;
  font-weight:650;
  letter-spacing:.1em;
  text-transform:uppercase;
}
.prose .alert-note{border-color:var(--color-line);border-inline-start-color:var(--color-info);background:var(--color-info-soft)}
.prose .alert-note .alert-title{color:var(--color-info)}
.prose .alert-tip{border-color:var(--color-line);border-inline-start-color:var(--color-success);background:var(--color-success-soft)}
.prose .alert-tip .alert-title{color:var(--color-success)}
.prose .alert-important{border-color:var(--color-line);border-inline-start-color:var(--color-important);background:var(--color-important-soft)}
.prose .alert-important .alert-title{color:var(--color-important)}
.prose .alert-warning{border-color:var(--color-line);border-inline-start-color:var(--color-warning);background:var(--color-warning-soft)}
.prose .alert-warning .alert-title{color:var(--color-warning)}
.prose .alert-caution{border-color:var(--color-line);border-inline-start-color:var(--color-danger);background:var(--color-danger-soft)}
.prose .alert-caution .alert-title{color:var(--color-danger)}

.prose details{
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  margin-block:1rem;
  padding:0 1rem;
}
.prose summary{
  display:flex;
  align-items:center;
  gap:.55ch;
  list-style:none;
  cursor:pointer;
  color:var(--color-ink);
  font-weight:600;
  padding:.65rem 0;
}
.prose summary::-webkit-details-marker{display:none}
.prose summary::before{
  content:'';
  flex-shrink:0;
  inline-size:.5em;
  block-size:.5em;
  margin-inline:.15em .4em;
  border:solid var(--color-muted);
  border-width:0 1.8px 1.8px 0;
  rotate:-45deg;
}
.prose details[open]>summary::before{rotate:45deg;border-color:var(--color-accent)}
.prose details::details-content{interpolate-size:allow-keywords;overflow:clip;contain:layout}
.prose details:not([open])::details-content{block-size:0}
.prose details>:last-child{margin-block-end:.85rem}

.prose hr{border:0;border-block-start:1px solid var(--color-line);margin:1.75rem 0}
.prose mark,.results mark{
  background:var(--color-mark);
  color:var(--color-ink);
  border-radius:2px;
  padding:0 .12em;
}
.doc-section.deferred{content-visibility:auto;contain-intrinsic-size:auto none auto 40rem}

/* Code snippet container: dark terminal card in every theme (matches Refined Curio). */
.snippet{
  margin:1.2rem 0;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  overflow:hidden;
  min-inline-size:0;
  background:var(--color-code-bg);
}
.snippet-bar{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:6px 10px;
  margin:0;
  padding:7px 10px 7px 14px;
  background:var(--color-code-bar);
  border-block-end:1px solid var(--color-code-line);
  font:550 11px/1.35 var(--font-mono);
}
.snippet-language{
  color:#97a3b2;
  letter-spacing:.08em;
  text-transform:uppercase;
  margin-inline-end:auto;
}
.snippet-status{color:#7ee2a8;font-size:11px}
.snippet-copy{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:5px;
  min-block-size:28px;
  min-inline-size:58px;
  border:1px solid #303c4b;
  border-radius:var(--radius-control);
  background:#182028;
  color:#cbd5e1;
  font:550 11.5px/1 var(--font-sans);
  padding:4px 10px;
  cursor:pointer;
  transition:background-color .14s ease,border-color .14s ease,color .14s ease;
}
.snippet-copy:hover{background:#222d3a;border-color:#4b5d73;color:#ffffff}
.snippet-copy[data-copy-state="done"]{border-color:#2c6e49;background:#10281c;color:#7ee2a8}
.snippet-copy[data-copy-state="done"]::before{content:'✓';content:'✓' / '';font-weight:700}

.prose pre{
  color-scheme:dark;
  display:flex;
  margin:0;
  background:var(--color-code-bg);
  color:var(--color-code-ink);
  padding:14px 16px;
  overflow:auto;
  font-family:var(--font-mono);
  font-size:13px;
  line-height:1.62;
  scroll-padding-inline:.75rem;
  --scrollbar-thumb:#475569;
  --scrollbar-track:var(--color-code-bg);
  scrollbar-width:thin;
  scrollbar-color:var(--scrollbar-thumb) var(--scrollbar-track);
}
.prose pre code{
  flex:none;
  background:transparent;
  border:0;
  padding:0;
  font-size:inherit;
  color:inherit;
}

/* Highlight.js tokens (exact match to apps/web/src/styles.css on dark code surface). */
.hljs-comment,.hljs-quote{color:#8b949e;font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-subst,.hljs-meta .hljs-keyword{color:#ff7b72}
.hljs-string,.hljs-doctag,.hljs-regexp,.hljs-attribute,.hljs-meta .hljs-string{color:#a5d6ff}
.hljs-number,.hljs-literal,.hljs-variable,.hljs-template-variable,.hljs-tag .hljs-attr{color:#79c0ff}
.hljs-title,.hljs-section,.hljs-selector-id,.hljs-title.function_,.hljs-title.class_{color:#d2a8ff}
.hljs-type,.hljs-built_in,.hljs-builtin-name,.hljs-class .hljs-title{color:#ffa657}
.hljs-tag,.hljs-name,.hljs-selector-class{color:#7ee787}
.hljs-symbol,.hljs-bullet,.hljs-link{color:#79c0ff}
.hljs-addition{color:#aff5b4;background:rgba(46,160,67,.2)}
.hljs-deletion{color:#ffdcd7;background:rgba(248,81,73,.2)}
.hljs-emphasis{font-style:italic}
.hljs-strong{font-weight:600}
:root[data-theme="high-contrast"] .snippet-language,
:root[data-theme="high-contrast"] .snippet-status{color:#ffffff}
:root[data-theme="high-contrast"] .snippet-copy{background:#000000;color:#ffffff;border-color:#ffffff}
:root[data-theme="high-contrast"] .snippet-copy:hover,
:root[data-theme="high-contrast"] .snippet-copy[data-copy-state="done"]{background:#ffffff;color:#000000;border-color:#ffffff}
:root[data-theme="high-contrast"] .hljs-comment,
:root[data-theme="high-contrast"] .hljs-quote{color:#d0d7de}

.clipboard-field{position:fixed;inset:0 auto auto 0;inline-size:1px;block-size:1px;opacity:0;pointer-events:none}

/* Refined data tables */
.table-scroll{
  display:flex;
  overflow:auto;
  max-inline-size:100%;
  max-block-size:min(40rem,80vh);
  max-block-size:min(40rem,80dvh);
  margin-block:1.15rem;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  container:table / inline-size scroll-state;
}
.prose table{
  flex:none;
  min-inline-size:100%;
  border-collapse:separate;
  border-spacing:0;
  font-size:13.5px;
  line-height:1.5;
}
.prose th,.prose td{
  border-block-end:1px solid var(--color-line);
  border-inline-end:1px solid var(--color-line);
  padding:9px 12px;
  text-align:start;
  vertical-align:top;
}
.prose tr>:last-child{border-inline-end:0}
.prose tbody tr:last-child>*{border-block-end:0}
.prose tbody tr:hover td{background:var(--color-surface-weak)}
.prose th{
  background:var(--color-surface-weak);
  color:var(--color-ink);
  font-weight:600;
  font-size:12.5px;
}
.prose thead th{position:sticky;inset-block-start:0;z-index:1}

/* Scrollability edge hints (block-axis on sticky nav/toc, inline-axis on tables/code). */
.rail-scroll::before,.rail-scroll::after,.toc::before,.toc::after,.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{
  content:'';
  position:sticky;
  z-index:2;
  pointer-events:none;
  opacity:0;
  transition:opacity .2s;
}
.rail-scroll::before,.rail-scroll::after,.toc::before,.toc::after{display:block;block-size:.75rem}
.rail-scroll::before,.toc::before{inset-block-start:0;margin-block-end:-.75rem;background:radial-gradient(farthest-side at 50% 0,var(--shadow-scroll),transparent)}
.rail-scroll::after,.toc::after{inset-block-end:0;margin-block-start:-.75rem;background:radial-gradient(farthest-side at 50% 100%,var(--shadow-scroll),transparent)}
.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{flex:none;inline-size:.75rem;align-self:stretch}
.table-scroll::before,.prose pre::before{inset-inline-start:0;margin-inline-end:-.75rem;background:radial-gradient(farthest-side at 0 50%,var(--shadow-scroll),transparent)}
.table-scroll::after,.prose pre::after{inset-inline-end:0;margin-inline-start:-.75rem;background:radial-gradient(farthest-side at 100% 50%,var(--shadow-scroll),transparent)}
.prose pre::before,.prose pre::after{--shadow-scroll:rgba(0,0,0,.75)}
@container scroll-state(scrollable:block-start){.rail-scroll::before,.toc::before{opacity:1}}
@container scroll-state(scrollable:block-end){.rail-scroll::after,.toc::after{opacity:1}}
@container scroll-state(scrollable:inline-start){.table-scroll::before,.prose pre::before{opacity:1}}
@container scroll-state(scrollable:inline-end){.table-scroll::after,.prose pre::after{opacity:1}}
@supports not (container-type:scroll-state){
  .rail-scroll::before,.rail-scroll::after,.toc::before,.toc::after{animation:show-shadow linear both;animation-timeline:scroll()}
  .table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{animation:show-shadow linear both;animation-timeline:scroll(inline)}
  .rail-scroll::before,.toc::before,.table-scroll::before,.prose pre::before{animation-range:0 2rem}
  .rail-scroll::after,.toc::after,.table-scroll::after,.prose pre::after{animation-direction:reverse;animation-range:calc(100% - 2rem) 100%}
}
@keyframes show-shadow{to{opacity:1}}

/* Prev / Next guide pager & footer */
.pager{
  display:grid;
  grid-template-columns:repeat(2,minmax(0,1fr));
  gap:12px;
  margin-block-start:2.25rem;
}
.pager-card{
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:13px 16px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  text-decoration:none;
  transition:border-color .16s ease,background-color .16s ease;
}
.pager-card:hover{border-color:var(--color-line-strong);background:var(--color-surface-weak)}
.pager-card--next{text-align:end;align-items:flex-end;grid-column:2}
.pager-label{display:inline-flex;align-items:center;gap:4px;font-family:var(--font-mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.1em;color:var(--color-muted)}
.pager-label svg{inline-size:13px;block-size:13px}
.pager-title{font-size:14px;font-weight:600;color:var(--color-ink)}

.page-foot{
  margin-block-start:2rem;
  padding-block-start:14px;
  border-block-start:1px solid var(--color-line);
  display:flex;
  justify-content:space-between;
  align-items:center;
  flex-wrap:wrap;
  gap:10px;
  font-family:var(--font-mono);
  font-size:11.5px;
  color:var(--color-muted);
}
.page-foot a{color:var(--color-muted);text-decoration:none}
.page-foot a:hover{color:var(--color-ink);text-decoration:underline}

/* ------------------------------------------------------------------ */
/* Search results                                                     */
/* ------------------------------------------------------------------ */

.results-head{
  display:flex;
  flex-wrap:wrap;
  align-items:flex-end;
  justify-content:space-between;
  gap:12px;
  padding-block-end:16px;
  margin-block-end:18px;
  border-block-end:1px solid var(--color-line);
}
.results-head h1{
  margin:6px 0 4px;
  font-family:var(--font-sans);
  font-size:clamp(1.75rem,1.3rem + 1.3vw,2.2rem);
  font-weight:650;
  line-height:1.1;
  letter-spacing:-0.035em;
  color:var(--color-ink);
}
.results-list{
  list-style:none;
  padding:0;
  margin:0;
  display:flex;
  flex-direction:column;
  gap:10px;
}
.result-card{
  position:relative;
  padding:15px 18px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
  transition:border-color .16s ease,background-color .16s ease;
}
.result-card:hover{border-color:var(--color-line-strong);background:var(--color-surface-weak)}
.result-card:has(a:focus-visible){outline:2.5px solid var(--focus-ring);outline-offset:2px}
.result-title{
  display:block;
  font-size:15px;
  font-weight:620;
  color:var(--color-ink);
  text-decoration:none;
}
.result-title::after{content:'';position:absolute;inset:0}
.result-title:focus-visible{outline:none}
.result-card .eyebrow{margin-block:4px 6px}
.result-card p{margin:0;font-size:13.5px;color:var(--color-muted);line-height:1.55}

.empty-state{
  display:flex;
  flex-direction:column;
  align-items:center;
  text-align:center;
  gap:10px;
  padding:44px 20px;
  border:1px solid var(--color-line);
  border-radius:var(--radius-card);
  background:var(--color-surface);
}
.empty-icon{
  display:grid;
  place-items:center;
  inline-size:40px;
  block-size:40px;
  border-radius:var(--radius-card);
  background:var(--color-surface-weak);
  color:var(--color-muted);
}
.empty-state h2{margin:4px 0 0;font-size:16px;font-weight:620;color:var(--color-ink)}
.empty-state p{margin:0;font-size:13.5px;color:var(--color-muted);max-inline-size:42ch}

/* ------------------------------------------------------------------ */
/* Mobile swipeable <dialog> navigation drawer (modern-web-guidance)  */
/* ------------------------------------------------------------------ */

.nav-drawer{
  --drawer-width:min(19.5rem,82dvw,100dvw - 24px);
  --drawer-backdrop:0;
  inset:0;
  inline-size:auto;
  block-size:auto;
  max-inline-size:none;
  max-block-size:none;
  margin:0;
  padding:0;
  border:0;
  background:transparent;
  color:var(--color-ink);
  overflow:visible;
}
.nav-drawer::backdrop{
  background:#05080b;
  opacity:calc(var(--drawer-backdrop) * 0.48);
}
.nav-drawer-scroller{
  position:relative;
  display:grid;
  grid-template-columns:var(--drawer-width) 100%;
  overflow-x:scroll;
  overscroll-behavior:none;
  scrollbar-width:none;
  scroll-snap-type:x mandatory;
}
.nav-drawer-scroller::-webkit-scrollbar{display:none}
.nav-drawer-scroller::after{
  content:'';
  scroll-snap-align:end;
  scroll-initial-target:nearest;
}
.nav-drawer-sheet{
  display:flex;
  flex-direction:column;
  block-size:100svh;
  background:var(--color-rail);
  border-inline-end:1px solid var(--color-line);
  overflow:hidden;
  scroll-snap-align:start;
}
.nav-drawer-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:14px 14px 12px;
  border-block-end:1px solid var(--color-line);
  flex:none;
}

@media(prefers-reduced-motion:no-preference){
  .nav-drawer-scroller{scroll-behavior:smooth}
}
@supports(animation-timeline:scroll()){
  .nav-drawer{
    timeline-scope:--drawer-fade;
    animation:fade-drawer-backdrop linear both;
    animation-timeline:--drawer-fade;
  }
  .nav-drawer-scroller{scroll-timeline:--drawer-fade x}
  @property --drawer-backdrop{
    syntax:'<number>';
    inherits:true;
    initial-value:0;
  }
  @keyframes fade-drawer-backdrop{
    0%{--drawer-backdrop:1}
    100%{--drawer-backdrop:0}
  }
}

/* ------------------------------------------------------------------ */
/* Responsive container & media rules                                 */
/* ------------------------------------------------------------------ */

@container main (inline-size < 52rem){
  .cards{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@container main (inline-size < 46rem){
  .hero-grid{grid-template-columns:minmax(0,1fr)}
  .hero-stage{border-inline-start:0;border-block-start:1px solid var(--color-line);min-block-size:12rem}
}
@container main (inline-size < 32rem){
  .cards{grid-template-columns:minmax(0,1fr)}
  .pager{grid-template-columns:minmax(0,1fr)}
  .pager-card--next{grid-column:auto;text-align:start;align-items:flex-start}
}

@container table (inline-size < 30rem){
  .table-scroll{max-block-size:none;border:0;background:transparent;border-radius:0}
  .prose :is(table,thead,tbody,tr,th,td){display:block}
  .prose thead{display:none}
  .prose table{min-inline-size:0;inline-size:100%}
  .prose tr{border:1px solid var(--color-line);border-radius:var(--radius-card);background:var(--color-surface);margin-block-end:10px;overflow:hidden}
  .prose td{border-inline-end:0}
  .prose td::before{display:block;margin-block-end:2px;font:600 10.5px/1.4 var(--font-mono);color:var(--color-muted);letter-spacing:.08em;text-transform:uppercase}
  ${stackedLabels}
}

@media(max-width:74rem){
  .page-grid{grid-template-columns:minmax(0,1fr);grid-template-areas:"head" "toc" "body"}
  .toc{
    position:static;
    max-block-size:none;
    overflow:visible;
    margin-block-end:20px;
    padding:0;
    border:1px solid var(--color-line);
    border-radius:var(--radius-card);
    background:var(--color-surface);
    container-type:normal;
  }
  .toc::before,.toc::after,.toc .eyebrow{display:none}
  .toc-toggle{
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:8px;
    inline-size:100%;
    min-block-size:40px;
    padding:8px 14px;
    border:0;
    background:var(--color-surface-weak);
    border-radius:var(--radius-card);
    font-family:var(--font-mono);
    font-size:11.5px;
    font-weight:600;
    letter-spacing:.06em;
    text-transform:uppercase;
    color:var(--color-ink);
    text-align:start;
  }
  .toc-toggle[aria-expanded="true"]{
    border-radius:var(--radius-card) var(--radius-card) 0 0;
    border-block-end:1px solid var(--color-line);
  }
  .toc-toggle svg{inline-size:15px;block-size:15px;color:var(--color-muted);transition:transform .18s ease}
  .toc-toggle[aria-expanded="true"] svg{transform:rotate(90deg);color:var(--color-accent)}
  .toc ol{padding:8px}
  .toc ol[hidden]{display:none}
}

@media(max-width:56.25rem){
  .shell{flex-direction:column}
  .rail{display:none}
  .mobile-bar{
    position:sticky;
    inset-block-start:0;
    z-index:30;
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:12px;
    min-block-size:56px;
    padding:8px 16px;
    background:var(--color-surface);
    border-block-end:1px solid var(--color-line);
  }
  .mobile-bar-actions{display:flex;align-items:center;gap:6px}
  .main-stage{padding:20px 18px 3.5rem}
}

@media(max-width:40rem){
  :root{--control-height:42px;--control-height-sm:36px}
  .stage-bar{flex-direction:column;align-items:stretch;gap:10px}
  .finder{inline-size:100%}
  .main-stage{padding:16px 14px 3rem}
  .hero-top{font-size:10px;padding:8px 14px}
  .prose pre{font-size:12.5px}
}

@media(hover:none),(pointer:coarse){
  .finder .curio-kbd{display:none}
}
@media(pointer:coarse){
  .rail-nav a,.toc a{min-block-size:44px;display:flex;align-items:center}
  .snippet-copy,.finder-clear,.toc-toggle,.btn-icon{min-block-size:44px;min-inline-size:44px}
  .section-permalink{min-inline-size:36px;min-block-size:44px}
}

@media(prefers-reduced-motion:no-preference){
  .prose summary::before{transition:rotate .2s}
  .prose details::details-content{transition:block-size .25s ease-in-out,content-visibility .25s;transition-behavior:allow-discrete}
}
@media(prefers-reduced-motion:reduce){
  .docs-app *,.docs-app *::before,.docs-app *::after{
    animation-duration:.01ms !important;
    transition-duration:.01ms !important;
    scroll-behavior:auto !important;
  }
}

@media(forced-colors:active){
  .rail-nav a[aria-current="page"],.toc a[aria-current="true"]{outline:1px solid Highlight;outline-offset:-1px}
  .rail-scroll::before,.rail-scroll::after,.toc::before,.toc::after,.table-scroll::before,.table-scroll::after,.prose pre::before,.prose pre::after{display:none}
  .prose mark,.results mark{forced-color-adjust:none;background:Mark;color:MarkText}
}
`;
