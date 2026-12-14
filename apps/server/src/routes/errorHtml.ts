function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface ServerErrorPageOptions {
  code: 'ERR_400' | 'ERR_401' | 'ERR_403' | 'ERR_404' | 'ERR_429' | 'ERR_500';
  title: string;
  headline: string;
  message: string;
  primaryHref: string;
  primaryLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
}

/** Status dot colour, matching the web ErrorPage: 404 → accent, 429 → warning, others → danger. */
function statusDotColor(code: ServerErrorPageOptions['code']): string {
  if (code === 'ERR_404') return 'var(--color-accent)';
  if (code === 'ERR_429') return 'var(--color-warning)';
  return 'var(--color-danger)';
}

/**
 * Architectural dot-grid HTML error page matching Curio's ErrorPage design
 * (0px sharp geometry, monochrome tokens, light/dark/high-contrast, zero external assets).
 *
 * The stage fills the whole viewport: `body` is a zero-margin full-height flex column and `main`
 * spans its full width and remaining height, centring the content. The illustration is locked to
 * the 280:150 viewBox ratio and scales with the viewport via `clamp()`; only the copy measure is
 * capped so lines stay readable on wide screens.
 */
export function renderServerErrorHtml(options: ServerErrorPageOptions): string {
  const dotColor = statusDotColor(options.code);
  const secondary =
    options.secondaryHref && options.secondaryLabel
      ? `<a class="btn btn-ghost" href="${escapeHtml(options.secondaryHref)}">${escapeHtml(options.secondaryLabel)}</a>`
      : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(options.title)}</title>
<style>
  :root {
    color-scheme: light dark;
    --color-canvas: #f8f7f7;
    --color-surface: #ffffff;
    --color-surface-weak: #f2f1f1;
    --color-line: #e4e2e2;
    --color-line-strong: #c9c6c6;
    --color-faint: #8e8b8b;
    --color-muted: #5c5959;
    --color-ink-soft: #2e2c2c;
    --color-ink: #111010;
    --color-ink-inverted: #ffffff;
    --color-accent: #0070f3;
    --color-danger: #d93025;
    --color-warning: #9a5b00;
    --grid-dot: rgba(0, 0, 0, 0.07);
    --font-sans: system-ui, -apple-system, "Segoe UI", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --color-canvas: #0f0e0e;
      --color-surface: #151313;
      --color-surface-weak: #1d1a1a;
      --color-line: #2a2727;
      --color-line-strong: #3d3939;
      --color-faint: #7b7676;
      --color-muted: #a6a1a1;
      --color-ink-soft: #d6d2d2;
      --color-ink: #f4f2f2;
      --color-ink-inverted: #111010;
      --color-warning: #ff9f0a;
      --grid-dot: rgba(255, 255, 255, 0.06);
    }
  }
  @media (prefers-contrast: more) {
    :root {
      color-scheme: light;
      --color-canvas: #ffffff;
      --color-surface: #ffffff;
      --color-surface-weak: #f2f2f2;
      --color-line: #000000;
      --color-line-strong: #000000;
      --color-faint: #000000;
      --color-muted: #000000;
      --color-ink-soft: #000000;
      --color-ink: #000000;
      --color-ink-inverted: #ffffff;
      --color-danger: #b00000;
      --color-warning: #7a4200;
      --grid-dot: transparent;
    }
  }
  * { box-sizing: border-box; border-radius: 0; }
  body {
    margin: 0;
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--color-canvas);
    color: var(--color-ink);
    font-family: var(--font-sans);
  }
  main {
    position: relative;
    width: 100%;
    flex: 1;
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: clamp(20px, 3vh, 36px);
    padding: clamp(56px, 9vh, 104px) clamp(20px, 5vw, 48px) clamp(32px, 6vh, 64px);
    background-color: var(--color-canvas);
    background-image: radial-gradient(var(--grid-dot) 1px, transparent 1px);
    background-size: 20px 20px;
    text-align: center;
  }
  .meta {
    position: absolute;
    inset: 20px 24px auto 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.1em;
    color: var(--color-faint);
  }
  .code { display: inline-flex; align-items: center; gap: 6px; }
  .dot { width: 6px; height: 6px; background: ${dotColor}; display: inline-block; }
  .art { width: clamp(240px, 36vw, 440px); max-width: 100%; aspect-ratio: 280 / 150; }
  .art svg { display: block; width: 100%; height: 100%; }
  .copy { max-width: 544px; }
  h1 {
    margin: 0;
    font-family: var(--font-mono);
    font-size: clamp(18px, 14px + 1vw, 26px);
    font-weight: 400;
    line-height: 1.3;
    letter-spacing: -0.02em;
    color: var(--color-ink);
  }
  p {
    margin: clamp(6px, 1vh, 10px) 0 0;
    font-size: clamp(14px, 12px + 0.4vw, 17px);
    line-height: 1.55;
    color: var(--color-muted);
    overflow-wrap: anywhere;
  }
  .actions { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px; }
  a.btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: clamp(8px, 1.2vh, 10px) clamp(14px, 1.5vw, 18px);
    font-size: clamp(12px, 11px + 0.2vw, 14px);
    font-weight: 500;
    text-decoration: none;
    border: 1px solid var(--color-ink);
    background: var(--color-ink);
    color: var(--color-ink-inverted);
  }
  a.btn:hover { background: var(--color-ink-soft); }
  a.btn:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  a.btn-ghost {
    border-color: var(--color-line);
    background: transparent;
    color: var(--color-muted);
  }
  a.btn-ghost:hover { border-color: var(--color-line-strong); background: transparent; color: var(--color-ink); }
</style></head>
<body><main>
  <div class="meta">
    <span class="code"><span class="dot" aria-hidden="true"></span>${escapeHtml(options.code)}</span>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <rect width="16" height="16" rx="2" fill="#2358c9" />
      <path d="M8 2.5 14 5.5 8 8.5 2 5.5Z M2 8l6 3 6-3 M2 10.5l6 3 6-3" fill="none" stroke="#fff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </div>
  <div class="art">
    <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true">
      <line x1="48" y1="126" x2="232" y2="126" stroke="var(--color-line)" stroke-width="1"/>
      <rect x="86" y="28" width="108" height="86" fill="var(--color-surface)" stroke="var(--color-line-strong)" stroke-width="1.5"/>
      <line x1="106" y1="54" x2="174" y2="54" stroke="var(--color-line-strong)" stroke-width="1.5"/>
      <line x1="106" y1="70" x2="156" y2="70" stroke="var(--color-line)" stroke-width="1.5" stroke-dasharray="4 3"/>
      <line x1="128" y1="84" x2="152" y2="104" stroke="var(--color-danger)" stroke-width="2"/>
      <line x1="152" y1="84" x2="128" y2="104" stroke="var(--color-danger)" stroke-width="2"/>
      <circle cx="194" cy="28" r="3.5" fill="${dotColor}"/>
    </svg>
  </div>
  <div class="copy">
    <h1>${escapeHtml(options.headline)}</h1>
    <p>${escapeHtml(options.message)}</p>
  </div>
  <div class="actions">
    <a class="btn" href="${escapeHtml(options.primaryHref)}">${escapeHtml(options.primaryLabel)}</a>
    ${secondary}
  </div>
</main></body></html>`;
}
