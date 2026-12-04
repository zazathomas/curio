/*
 * Pre-paint theme boot (UI-UX U1).
 *
 * Loaded synchronously from <head> so the correct theme is applied before the first
 * paint — zero flash of the wrong theme. Same-origin static file, no third-party or
 * CDN requests, no inline script (keeps the strict CSP story intact).
 *
 * Reads the visitor's stored preference from localStorage ("curio:theme":
 * "system" | "light" | "dark" | "high-contrast"), resolves "system" against
 * prefers-color-scheme, sets <html data-theme>, and updates <meta name="theme-color">.
 */
(function () {
  'use strict';
  var preference = 'dark';
  try {
    var stored = window.localStorage.getItem('curio:theme');
    if (stored === 'light' || stored === 'dark' || stored === 'high-contrast' || stored === 'system') {
      preference = stored;
    }
  } catch {
    /* Private mode or storage disabled: fall back to "dark". */
  }

  var resolved = preference;
  if (preference === 'system') {
    resolved = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  var root = window.document.documentElement;
  root.dataset.theme = resolved;

  /* Keep the browser UI (PWA standalone) in sync with the active theme. */
  var meta = window.document.querySelector('meta[name="theme-color"]');
  if (meta) {
    var colors = { light: '#fbfbfb', dark: '#0c0c0c', 'high-contrast': '#ffffff' };
    meta.setAttribute('content', colors[resolved] || colors.dark);
  }
})();
