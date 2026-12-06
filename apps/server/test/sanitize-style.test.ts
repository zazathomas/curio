/**
 * Regression tests for SVG `<style>` sanitization and truthful removal diagnostics.
 *
 * Before this suite, the text content of `<style>` elements passed through uninspected, so
 * `@import url(https://...)` and `url(https://...)` in CSS reached the browser, and a
 * `<?xml-stylesheet?>` processing instruction was dropped without being reported.
 */

import { describe, expect, it } from 'vitest';
import { isSvgDirty, sanitizeSvg, validateSvgWellFormedness } from '../src/services/sanitize.js';

const svg = (body: string): string => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;

describe('SVG <style> sanitization', () => {
  it('strips @import and external url() from style text', () => {
    const result = sanitizeSvg(
      svg(
        '<style>@import url(https://evil.example/a.css); .a { fill: red; background: url(http://x.example/x.png); }</style><circle r="3"/>',
      ),
    );
    expect(result.svg).not.toContain('@import');
    expect(result.svg).not.toContain('evil.example');
    expect(result.svg).not.toContain('x.example');
    expect(result.svg).toContain('.a { fill: red; }');
    expect(result.svg).toContain('<circle r="3"/>');
    expect(result.removed).toEqual(['style:@import', 'style:url()']);
  });

  it('keeps a <style> block that only references fragments byte-for-byte', () => {
    const css = '.b { fill: url(#grad); } .c { fill: URL("#grad2"); } .d > .e { stroke: red; }';
    const input = svg(`<style type="text/css">${css}</style>`);
    const result = sanitizeSvg(input);
    expect(result.svg).toBe(input);
    expect(result.removed).toEqual([]);
    expect(isSvgDirty(input)).toBe(false);
  });

  it('drops only the unsafe declaration and keeps the rest of the block', () => {
    const result = sanitizeSvg(
      svg(
        '<style>@media (max-width: 100px) { .a { background: url(https://evil.example/x) } .b { color: red } }</style>',
      ),
    );
    expect(result.svg).toBe(svg('<style>@media (max-width: 100px) { .a {} .b { color: red } }</style>'));
    expect(result.removed).toEqual(['style:url()']);
  });

  it('decodes XML entities and CSS escapes before inspecting style text', () => {
    // `&#64;` is `@` to the XML parser and `\69` is `i` to the CSS parser.
    const entityEncoded = sanitizeSvg(svg('<style>&#64;import url(https://evil.example/a.css);</style>'));
    expect(entityEncoded.svg).not.toContain('@import');
    expect(entityEncoded.svg).not.toContain('evil.example');
    expect(entityEncoded.removed).toEqual(['style:@import']);

    const escapeEncoded = sanitizeSvg(
      svg('<style>@\\69mport "https://evil.example/a.css"; .a { background: u\\72 l(https://evil.example) }</style>'),
    );
    expect(escapeEncoded.svg).not.toContain('evil.example');
    expect(escapeEncoded.removed).toEqual(['style:@import', 'style:url()']);
  });

  it('removes script bindings, expression(), image-set() and script-bearing URL schemes', () => {
    const result = sanitizeSvg(
      svg(
        [
          '<style>',
          '.a { behavior: url(#x.htc) }',
          '.b { -moz-binding: url(https://evil.example/x.xml) }',
          '.c { width: expression(alert(1)) }',
          '.d { background: image-set("https://evil.example/a.png" 1x) }',
          '.e { fill: url(javascript:alert(1)) }',
          '.f { background: url(data:text/html,x) }',
          '.g { filter: progid:DXImageTransform.Microsoft.AlphaImageLoader(src="javascript:alert(1)") }',
          '.ok { color: red }',
          '</style>',
        ].join(''),
      ),
    );
    expect(result.svg).not.toContain('behavior');
    expect(result.svg).not.toContain('moz-binding');
    expect(result.svg).not.toContain('expression(');
    expect(result.svg).not.toContain('image-set');
    expect(result.svg).not.toContain('javascript:');
    expect(result.svg).not.toContain('data:');
    expect(result.svg).not.toContain('evil.example');
    expect(result.svg).toContain('.ok { color: red }');
    expect(result.removed).toEqual([
      'style:behavior',
      'style:-moz-binding',
      'style:expression()',
      'style:image-set()',
      'style:url()',
      'style:unsafe-scheme',
    ]);
  });

  it('fails closed on unclosed url() and on comments inside a url() argument', () => {
    // `url(/**/#g)` is not a fragment reference for a CSS tokenizer: the comment is part of
    // the (relative) URL it fetches.
    const comment = sanitizeSvg(svg('<style>.a { fill: url(/**/#g) }</style>'));
    expect(comment.svg).toBe(svg('<style>.a {}</style>'));
    expect(comment.removed).toEqual(['style:url()']);

    const unclosed = sanitizeSvg(svg('<style>.a { background: url(https://evil.example}</style>'));
    expect(unclosed.svg).not.toContain('evil.example');
    expect(unclosed.removed).toEqual(['style:url()']);

    // A comment after a fragment reference is ordinary CSS and stays.
    const trailing = sanitizeSvg(svg('<style>.a { fill: url(#g) /* gradient */ }</style>'));
    expect(trailing.removed).toEqual([]);
    expect(trailing.svg).toContain('url(#g) /* gradient */');
  });

  it('scrubs the concatenated text of <style> so a construct cannot be split across markup', () => {
    // A browser builds the stylesheet from every text node under <style>, so this is
    // `@import "https://evil.example/a.css";` unless the whole text is inspected as a unit.
    const splitImport = sanitizeSvg(svg('<style>@imp<b>ort "https://evil.example/a.css";</style>'));
    expect(splitImport.svg).toBe(svg('<style></style>'));
    expect(splitImport.removed).toEqual(['style-embedded:<b>', 'style:@import']);

    const splitUrl = sanitizeSvg(svg('<style>.a { background: ur<i>l(https://evil.example) }</style>'));
    expect(splitUrl.svg).toBe(svg('<style>.a {}</style>'));
    expect(splitUrl.removed).toEqual(['style-embedded:<i>', 'style:url()']);
  });

  it('flattens nested <style> markup, drops dropped elements inside it, and keeps safe rules', () => {
    const nested = sanitizeSvg(
      svg('<style>@import url(https://evil.example);<style>.x { color: blue }</style>.y { fill: green }</style>'),
    );
    expect(nested.svg).toBe(svg('<style>.x { color: blue }.y { fill: green }</style>'));
    expect(nested.removed).toEqual(['style-embedded:<style>', 'style-embedded:</style>', 'style:@import']);
    expect(validateSvgWellFormedness(nested.svg, nested.removed)).toEqual({ ok: true });

    const script = sanitizeSvg(svg('<style><script>alert(1)</script>.a { fill: red }</style>'));
    expect(script.svg).toBe(svg('<style>.a { fill: red }</style>'));
    expect(script.removed).toEqual(['<script>']);
  });

  it('re-escapes XML text when a scrubbed block contains an encoded </style>', () => {
    const result = sanitizeSvg(
      svg('<style>.a { content: "&#60;/style>" } @import url(https://evil.example);</style>'),
    );
    // A literal `</style>` in the output would end the element early in the browser.
    expect(result.svg).toBe(svg('<style>.a { content: "&lt;/style>" }</style>'));
    expect(result.removed).toEqual(['style:@import']);
    expect(validateSvgWellFormedness(result.svg, result.removed)).toEqual({ ok: true });
  });
});

describe('processing instructions and removal diagnostics', () => {
  it('drops <?xml-stylesheet?> and reports it, while the XML declaration is dropped silently', () => {
    const input =
      '<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>' +
      svg('<rect width="1" height="1"/>');
    const result = sanitizeSvg(input);
    expect(result.svg).not.toContain('xml-stylesheet');
    expect(result.svg).not.toContain('evil.example');
    expect(result.svg).toBe(svg('<rect width="1" height="1"/>'));
    expect(result.removed).toEqual(['<?xml-stylesheet?>']);
  });

  it('ends a processing instruction at ?> even when its data contains >', () => {
    const result = sanitizeSvg('<?xml-stylesheet href="a>b"?>' + svg('<rect width="1" height="1"/>'));
    expect(result.svg).not.toContain('b"?>');
    expect(result.svg).toBe(svg('<rect width="1" height="1"/>'));
  });

  it('fails closed on an unterminated processing instruction', () => {
    const result = sanitizeSvg('<?xml-stylesheet href="x">' + svg('<rect width="1" height="1"/>'));
    expect(result.svg).not.toContain('<svg');
    expect(result.removed).toEqual(['<?xml-stylesheet?>', 'unclosed-processing-instruction']);
    expect(validateSvgWellFormedness(result.svg, result.removed).ok).toBe(false);
  });

  it('reports only what was actually stripped', () => {
    const clean = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="#s"><text>t</text></a><rect style="fill:url(#g)"/></svg>',
    );
    expect(clean.removed).toEqual([]);

    // The external link is stripped by the attribute pass and reported there; no second,
    // unbacked `external-href` entry is added.
    const external = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="https://evil.example/x"><text>t</text></a></svg>',
    );
    expect(external.svg).not.toContain('evil.example');
    expect(external.removed).toEqual(['@xlink:href']);

    // `&amp;#35;x` is the relative URL `&#35;x` to a browser, not a fragment reference.
    const encoded = sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><a href="&amp;#35;x"><text>t</text></a></svg>');
    expect(encoded.svg).not.toContain('#35;');
    expect(encoded.removed).toEqual(['@href']);
  });
});
