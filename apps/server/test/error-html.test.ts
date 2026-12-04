/**
 * Standalone server error page (renderServerErrorHtml): the dot-grid stage must fill the
 * viewport, the illustration must scale without distortion, and the template must keep its
 * design invariants (0px geometry, monochrome buttons, no external assets, escaping).
 */

import { describe, expect, it } from 'vitest';
import { renderServerErrorHtml, type ServerErrorPageOptions } from '../src/routes/errorHtml.js';

const base: ServerErrorPageOptions = {
  code: 'ERR_400',
  title: 'Invalid authorization request',
  headline: 'Invalid authorization request',
  message: 'redirect_uri must be an absolute URL.',
  primaryHref: '/',
  primaryLabel: '← Back to library',
};

function render(overrides: Partial<ServerErrorPageOptions> = {}): string {
  return renderServerErrorHtml({ ...base, ...overrides });
}

function css(html: string): string {
  const start = html.indexOf('<style>');
  const end = html.indexOf('</style>');
  expect(start, 'template embeds a <style> block').toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return html.slice(start + '<style>'.length, end);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Declarations of the first `selector { ... }` rule in `source`, whitespace-normalized. */
function rule(source: string, selector: string): string {
  const match = new RegExp(`(?:^|[}\\s])${escapeRegExp(selector)}\\s*\\{([^{}]*)\\}`).exec(source);
  if (!match?.[1]) throw new Error(`No CSS rule for "${selector}"`);
  return match[1].replace(/\s+/g, ' ').trim();
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe('renderServerErrorHtml full-viewport stage', () => {
  it('makes body a zero-margin full-height flex column without boxed padding', () => {
    const body = rule(css(render()), 'body');
    expect(body).toContain('margin: 0;');
    expect(body).toContain('min-height: 100vh;');
    expect(body).toContain('min-height: 100dvh;');
    expect(body).toContain('display: flex;');
    expect(body).toContain('flex-direction: column;');
    expect(body).not.toContain('padding');
    expect(body).not.toContain('place-items');
  });

  it('lets main span the full viewport with centered content and no card cap', () => {
    const html = render();
    const main = rule(css(html), 'main');
    expect(main).toContain('position: relative;');
    expect(main).toContain('width: 100%;');
    expect(main).toContain('flex: 1;');
    expect(main).toContain('min-height: 100vh;');
    expect(main).toContain('min-height: 100dvh;');
    expect(main).toContain('flex-direction: column;');
    expect(main).toContain('align-items: center;');
    expect(main).toContain('justify-content: center;');
    expect(main).toMatch(/padding: clamp\([^)]*\) clamp\([^)]*\) clamp\([^)]*\);/);
    expect(main).toContain('background-image: radial-gradient(var(--grid-dot) 1px, transparent 1px);');
    expect(main).not.toContain('max-width');
    expect(main).not.toContain('border:');
    expect(html).not.toContain('560px');
    expect(html).not.toContain('380px');
  });

  it('pins the meta row to the full-width top corners', () => {
    const html = render();
    const meta = rule(css(html), '.meta');
    expect(meta).toContain('position: absolute;');
    expect(meta).toContain('inset: 20px 24px auto 24px;');
    expect(meta).toContain('justify-content: space-between;');
    expect(html).toContain(`<span class="dot" aria-hidden="true"></span>${base.code}`);
  });

  it('wraps the content in a single main landmark inside a complete document', () => {
    const html = render();
    expect(html.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(count(html, '<main>')).toBe(1);
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(html.endsWith('</main></body></html>')).toBe(true);
  });
});

describe('renderServerErrorHtml proportional illustration and type', () => {
  it('locks .art to the 280:150 viewBox ratio and scales it with the viewport', () => {
    const art = rule(css(render()), '.art');
    expect(art).toContain('width: clamp(240px, 36vw, 440px);');
    expect(art).toContain('max-width: 100%;');
    expect(art).toContain('aspect-ratio: 280 / 150;');
    expect(art).not.toMatch(/\bheight:/);
  });

  it('renders the inline SVG without rigid width/height attributes and fills .art', () => {
    const html = render();
    const artSvg = rule(css(html), '.art svg');
    expect(artSvg).toContain('display: block;');
    expect(artSvg).toContain('width: 100%;');
    expect(artSvg).toContain('height: 100%;');

    const illustration = /<svg viewBox="0 0 280 150"[^>]*>/.exec(html)?.[0];
    expect(illustration, 'illustration svg with the 280x150 viewBox').toBeDefined();
    expect(illustration).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(illustration).toContain('aria-hidden="true"');
    expect(illustration).not.toMatch(/\swidth="\d+"/);
    expect(illustration).not.toMatch(/\sheight="\d+"/);
  });

  it('scales h1 and p with clamp() while capping the copy measure', () => {
    const html = render();
    const stylesheet = css(html);
    const h1 = rule(stylesheet, 'h1');
    const p = rule(stylesheet, 'p');
    expect(h1).toMatch(/font-size: clamp\(\d+px, [^)]+, \d+px\);/);
    expect(h1).toContain('font-family: var(--font-mono);');
    expect(h1).toContain('color: var(--color-ink);');
    expect(p).toMatch(/font-size: clamp\(\d+px, [^)]+, \d+px\);/);
    expect(p).toContain('line-height: 1.55;');
    expect(p).toContain('color: var(--color-muted);');
    expect(rule(stylesheet, '.copy')).toContain('max-width: 544px;');
    expect(html).toMatch(/<div class="copy">\s*<h1>[^<]*<\/h1>\s*<p>[^<]*<\/p>\s*<\/div>/);
  });
});

describe('renderServerErrorHtml design invariants', () => {
  it('keeps 0px geometry and monochrome inverted-ink buttons', () => {
    const stylesheet = css(render());
    expect(rule(stylesheet, '*')).toContain('border-radius: 0;');
    const primary = rule(stylesheet, 'a.btn');
    expect(primary).toContain('border: 1px solid var(--color-ink);');
    expect(primary).toContain('background: var(--color-ink);');
    expect(primary).toContain('color: var(--color-ink-inverted);');
    expect(primary).not.toContain('border-radius');
    const ghost = rule(stylesheet, 'a.btn-ghost');
    expect(ghost).toContain('border-color: var(--color-line);');
    expect(ghost).toContain('background: transparent;');
    expect(ghost).toContain('color: var(--color-muted);');
    // The ghost button must stay transparent on hover; `a.btn:hover` would otherwise fill it
    // with ink-soft behind ink-coloured text.
    expect(rule(stylesheet, 'a.btn-ghost:hover')).toContain('background: transparent;');
  });

  it('ships zero external assets', () => {
    const html = render();
    expect(html).not.toMatch(/<(?:script|link|img|iframe|video|audio|source)\b/i);
    expect(html).not.toMatch(/@import|url\(\s*['"]?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('defines light, dark, and high-contrast tokens including --color-warning', () => {
    const stylesheet = css(render());
    const light = rule(stylesheet, ':root');
    expect(light).toContain('color-scheme: light dark;');
    expect(light).toContain('--color-warning: #9a5b00;');
    expect(light).toContain('--grid-dot: rgba(0, 0, 0, 0.07);');

    const dark = stylesheet.slice(stylesheet.indexOf('@media (prefers-color-scheme: dark)'));
    expect(dark).toBeTruthy();
    expect(rule(dark, ':root')).toContain('--color-warning: #ff9f0a;');
    expect(rule(dark, ':root')).toContain('--grid-dot: rgba(255, 255, 255, 0.06);');

    const contrast = stylesheet.slice(stylesheet.indexOf('@media (prefers-contrast: more)'));
    expect(contrast).toBeTruthy();
    expect(rule(contrast, ':root')).toContain('--color-warning: #7a4200;');
    expect(rule(contrast, ':root')).toContain('--color-line: #000000;');
  });

  it('colors the status dot like ErrorPage (404 accent, 429 warning, others danger)', () => {
    const dotFor = (code: ServerErrorPageOptions['code']): string => rule(css(render({ code })), '.dot');
    expect(dotFor('ERR_404')).toContain('background: var(--color-accent);');
    expect(dotFor('ERR_429')).toContain('background: var(--color-warning);');
    for (const code of ['ERR_400', 'ERR_401', 'ERR_403', 'ERR_500'] as const) {
      expect(dotFor(code), code).toContain('background: var(--color-danger);');
    }
    // The illustration's accent circle follows the same status colour.
    expect(render({ code: 'ERR_429' })).toContain('<circle cx="194" cy="28" r="3.5" fill="var(--color-warning)"/>');
    expect(render({ code: 'ERR_404' })).toContain('<circle cx="194" cy="28" r="3.5" fill="var(--color-accent)"/>');
  });
});

describe('renderServerErrorHtml actions and escaping', () => {
  it('renders the secondary ghost button only when both href and label are provided', () => {
    const withSecondary = render({ secondaryHref: '/auth/signin', secondaryLabel: '← Library' });
    expect(withSecondary).toContain('<a class="btn btn-ghost" href="/auth/signin">← Library</a>');
    expect(count(withSecondary, '<a class="btn')).toBe(2);
    expect(withSecondary.indexOf('<a class="btn" href="/"')).toBeLessThan(
      withSecondary.indexOf('<a class="btn btn-ghost"'),
    );

    const without = render();
    expect(without).toContain('<a class="btn" href="/">← Back to library</a>');
    expect(without).not.toContain('<a class="btn btn-ghost"');
    expect(count(without, '<a class="btn')).toBe(1);

    expect(render({ secondaryHref: '/auth/signin' })).not.toContain('<a class="btn btn-ghost"');
    expect(render({ secondaryLabel: '← Library' })).not.toContain('<a class="btn btn-ghost"');
  });

  it('escapes every interpolated option', () => {
    const payload = `"><script>alert(1)</script>'&`;
    const escaped = '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&#39;&amp;';
    const html = render({
      title: payload,
      headline: payload,
      message: payload,
      primaryHref: `/${payload}`,
      primaryLabel: payload,
      secondaryHref: `/${payload}`,
      secondaryLabel: payload,
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)</');
    expect(html).not.toContain('"><script');
    // Every anchor stays well-formed: no quote or tag can break out of an attribute or label.
    const anchors = html.match(/<a [^>]*>[^<]*<\/a>/g) ?? [];
    expect(anchors).toHaveLength(2);
    for (const anchor of anchors) {
      expect(anchor).toMatch(/^<a class="btn(?: btn-ghost)?" href="[^"<>]*">[^<>]*<\/a>$/);
    }
    // title, headline, message, both hrefs and both labels: seven fields, seven escapes.
    expect(count(html, escaped)).toBe(7);
    expect(html).toContain(`<title>${escaped}</title>`);
    expect(html).toContain(`<h1>${escaped}</h1>`);
    expect(html).toContain(`<p>${escaped}</p>`);
    expect(html).toContain(`href="/${escaped}">${escaped}</a>`);
  });

  it('escapes single characters in each field independently', () => {
    const html = render({
      title: 'a & b',
      headline: 'x < y',
      message: 'quote " and \'',
      primaryLabel: '</a>',
    });
    expect(html).toContain('<title>a &amp; b</title>');
    expect(html).toContain('<h1>x &lt; y</h1>');
    expect(html).toContain('quote &quot; and &#39;');
    expect(html).toContain('&lt;/a&gt;</a>');
  });
});
