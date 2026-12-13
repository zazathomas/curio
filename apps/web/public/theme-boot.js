/*
 * Pre-paint theme boot (UI-UX U1).
 *
 * Loaded synchronously from <head> so the correct theme is applied before the first
 * paint — zero flash of the wrong theme. Same-origin static file, no third-party or
 * CDN requests, no inline script (keeps the strict CSP story intact).
 *
 * Reads the visitor's stored preference from localStorage ("curio:theme":
 * "system" | "light" | "dark" | "high-contrast") and resolves "system" against
 * prefers-color-scheme. A new visitor, an invalid value or unavailable storage all
 * resolve to Refined light (the default) so first paint matches the app.
 */
(function () {
  'use strict';
  var preference = 'light';
  try {
    var stored = window.localStorage.getItem('curio:theme');
    if (stored === 'light' || stored === 'dark' || stored === 'high-contrast' || stored === 'system') {
      preference = stored;
    }
  } catch {
    /* Private mode or storage disabled: fall back to light. */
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
    var colors = { light: '#fbfcfe', dark: '#0d1117', 'high-contrast': '#ffffff' };
    meta.setAttribute('content', colors[resolved] || colors.light);
  }
})();
