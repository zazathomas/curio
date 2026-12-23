import { describe, expect, it } from 'vitest';
import { validateBundle, validateBundlePath, validatePayloadSize, validateTextEncoding } from '@curio/shared';
import {
  MAX_BRIDGE_LINK_URL_LENGTH,
  bridgeMessageSchema,
  bridgeOpenLinkSchema,
  parseSafeExternalUrl,
} from '@curio/shared/schemas';

describe('validateBundlePath', () => {
  const rejected = [
    '',
    '/etc/passwd',
    'a/../b',
    '..',
    'a\\b',
    'a\0b',
    'C:/windows/system32',
    'c:\\windows',
    '//evil.example.com/x.js',
    'http://evil.example.com/x.js',
    'https://evil.example.com/x.js',
    'app//main.js',
    'a/./b',
  ];
  for (const path of rejected) {
    it(`rejects ${JSON.stringify(path)}`, () => {
      const result = validateBundlePath(path);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('path_invalid');
    });
  }

  const accepted = ['index.html', 'styles/app.css', 'data.v1.json', 'assets/img_1.png', 'a/b/c/d.js'];
  for (const path of accepted) {
    it(`accepts ${path}`, () => {
      expect(validateBundlePath(path)).toEqual({ ok: true });
    });
  }
});

describe('validateBundle', () => {
  it('requires a supported bundle type and entrypoint', () => {
    const ok = validateBundle('text/html', { 'index.html': '<p>x</p>' }, { maxFiles: 50 });
    expect(ok).toEqual({ ok: true });

    const noEntry = validateBundle('text/html', { 'app.js': 'x' }, { maxFiles: 50 });
    expect(noEntry.ok).toBe(false);
    if (!noEntry.ok) expect(noEntry.message).toContain('entrypoint');

    const unsupported = validateBundle('text/markdown', { 'index.html': 'x' }, { maxFiles: 50 });
    expect(unsupported.ok).toBe(false);

    const react = validateBundle('application/vnd.curio.react', { 'App.tsx': 'x' }, { maxFiles: 50 });
    expect(react).toEqual({ ok: true });

    const tooMany = validateBundle('text/html', { 'index.html': 'x', 'b.js': 'y' }, { maxFiles: 1 });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(tooMany.limit).toBe(1);
      expect(tooMany.observed).toBe(2);
    }
  });
});

describe('validateTextEncoding', () => {
  it('accepts valid UTF-8', () => {
    const res = validateTextEncoding(new TextEncoder().encode('# héllo'));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.text).toBe('# héllo');
  });

  it('accepts BOM-marked UTF-16LE', () => {
    const text = 'hello world';
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes[0] = 0xff;
    bytes[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      bytes[2 + i * 2] = code & 0xff;
      bytes[3 + i * 2] = code >> 8;
    }
    const res = validateTextEncoding(bytes);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.text).toBe('hello world');
  });

  it('rejects invalid UTF-8 with line and column', () => {
    const bytes = new Uint8Array([0x61, 0x0a, 0x62, 0x0a, 0xff, 0xfe, 0x63]);
    const res = validateTextEncoding(bytes);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('encoding_invalid');
      expect(res.line).toBe(3);
      expect(res.column).toBe(1);
    }
  });

  it('rejects literal U+FFFD replacement characters', () => {
    const bytes = new TextEncoder().encode('line one\nline \uFFFD two');
    const res = validateTextEncoding(bytes);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.line).toBe(2);
      expect(res.column).toBe(6);
    }
  });

  it('rejects NUL bytes with the line and column of the first byte', () => {
    const res = validateTextEncoding(new TextEncoder().encode('line one\nline \u0000 two'));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('encoding_invalid');
      expect(res.message).toBe('Content contains a NUL byte (U+0000) at line 2, column 6.');
      expect(res.line).toBe(2);
      expect(res.column).toBe(6);
    }
  });

  it('rejects lone UTF-16 surrogates at their original position', () => {
    // TextEncoder turns an unpaired surrogate into U+FFFD, so the decoded text has exactly one
    // replacement character where the surrogate stood and the column stays accurate.
    const high = validateTextEncoding(new TextEncoder().encode('bad \uD800 title'));
    expect(high.ok).toBe(false);
    if (!high.ok) {
      expect(high.code).toBe('encoding_invalid');
      expect(high.message).toBe('Content contains an invalid character (U+FFFD) at line 1, column 5.');
      expect(high.line).toBe(1);
      expect(high.column).toBe(5);
    }

    const low = validateTextEncoding(new TextEncoder().encode('first\n\uDC00 leading low surrogate'));
    expect(low.ok).toBe(false);
    if (!low.ok) expect([low.line, low.column]).toEqual([2, 1]);

    // Reversed order is two lone surrogates, not a pair; the first one is reported.
    const reversed = validateTextEncoding(new TextEncoder().encode('pair\uDC00\uD800swapped'));
    expect(reversed.ok).toBe(false);
    if (!reversed.ok) expect(reversed.column).toBe(5);
  });

  it('accepts valid surrogate pairs (emoji) and accented characters', () => {
    const text = 'Launch 🚀 — café naïve 👩‍🚀';
    const res = validateTextEncoding(new TextEncoder().encode(text));
    expect(res).toEqual({ ok: true, text });
  });
});

describe('validatePayloadSize', () => {
  it('names the configured limit and observed size', () => {
    const res = validatePayloadSize(11, 10, 'Content');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('size_exceeded');
      expect(res.message).toContain('11');
      expect(res.message).toContain('10');
      expect(res.limit).toBe(10);
      expect(res.observed).toBe(11);
    }
  });

  it('passes when under the limit', () => {
    expect(validatePayloadSize(10, 10)).toEqual({ ok: true });
  });
});

/* ----------------- Host-mediated external links (RD-6 curio:open-link) ----------------- */

// Every one of these must be refused both by the validator and by the bridge schema.
const UNSAFE_LINKS = [
  // Empty or whitespace only.
  '',
  '   ',
  // Non-http(s) schemes the frame keeps handling (or refusing) itself.
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'blob:https://example.com/6f1c2a',
  'mailto:someone@example.com',
  'ftp://example.com/pub',
  'file:///etc/passwd',
  // Relative, protocol-relative, and fragment-only targets.
  '/docs/getting-started',
  'next-page.html',
  '../up',
  '#section-2',
  '//cdn.example.com/library.js',
  // No explicit "scheme://" prefix.
  'https:example.com',
  'https://',
  'http://',
  // Embedded credentials, including the trusted-looking-host spoof.
  'https://user:pass@example.com/',
  'https://user@example.com/',
  'https://trusted.example.com@evil.example.com/',
  // ASCII control characters anywhere in the value.
  'https://exa\u0000mple.com/',
  'https://example.com/one\ntwo',
  'https://example.com/a\tb',
  'https://example.com/end\u007f',
];

// The space in this path canonicalises to "%20", so the canonical URL is two characters
// longer than the raw value.
const SPACED_LINK = 'https://example.com/a b';
const SPACED_LINK_PADDING = MAX_BRIDGE_LINK_URL_LENGTH - SPACED_LINK.length;
/** Raw length 2046; canonical length exactly MAX_BRIDGE_LINK_URL_LENGTH. */
const LONGEST_SAFE_LINK = SPACED_LINK + 'a'.repeat(SPACED_LINK_PADDING - 2);
/** Raw length 2048 (within the schema's `.max()`); canonical length 2050. */
const OVERLONG_CANONICAL_LINK = SPACED_LINK + 'a'.repeat(SPACED_LINK_PADDING);

describe('parseSafeExternalUrl', () => {
  it('returns the canonical form of an explicit http(s) URL', () => {
    expect(parseSafeExternalUrl('https://example.com')).toBe('https://example.com/');
    expect(parseSafeExternalUrl('http://example.com/guide?step=2#setup')).toBe(
      'http://example.com/guide?step=2#setup',
    );
    // Trimmed, with the scheme and host normalised and the path left as written.
    expect(parseSafeExternalUrl('  HTTPS://Example.COM/Docs  ')).toBe('https://example.com/Docs');
    expect(parseSafeExternalUrl('https://example.com:443/a b')).toBe('https://example.com/a%20b');
    expect(parseSafeExternalUrl('https://bücher.example/suche')).toBe(
      'https://xn--bcher-kva.example/suche',
    );
  });

  for (const value of UNSAFE_LINKS) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      expect(parseSafeExternalUrl(value)).toBeNull();
    });
  }

  it('applies MAX_BRIDGE_LINK_URL_LENGTH to the canonical URL', () => {
    expect(MAX_BRIDGE_LINK_URL_LENGTH).toBe(2048);
    expect(parseSafeExternalUrl(LONGEST_SAFE_LINK)).toBe(
      `https://example.com/a%20b${'a'.repeat(SPACED_LINK_PADDING - 2)}`,
    );
    expect(parseSafeExternalUrl(OVERLONG_CANONICAL_LINK)).toBeNull();
  });
});

describe('bridgeOpenLinkSchema', () => {
  const openLink = (url: unknown): unknown => ({ type: 'curio:open-link', url });

  it('accepts a gallery picture only as a bounded raster image', () => {
    const picture = (image: string) => bridgeMessageSchema.safeParse({ type: 'curio:thumbnail', image }).success;
    expect(picture('data:image/webp;base64,UklGRg==')).toBe(true);
    for (const image of [
      'data:image/svg+xml;base64,PHN2Zy8+',
      'data:text/html;base64,PGI+',
      'https://example.com/a.webp',
      'data:image/webp;base64,"onerror=x',
      `data:image/webp;base64,${'A'.repeat(600_001)}`,
    ]) {
      expect(picture(image), image.slice(0, 40)).toBe(false);
    }
  });

  it('accepts an http(s) URL, including through bridgeMessageSchema', () => {
    for (const url of ['https://example.com/docs?q=1', 'HTTP://example.com:8080/#top', LONGEST_SAFE_LINK]) {
      const parsed = bridgeMessageSchema.safeParse(openLink(url));
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data).toEqual({ type: 'curio:open-link', url });
    }
    expect(bridgeMessageSchema.safeParse({ type: 'curio:ready' }).success).toBe(true);
  });

  for (const value of UNSAFE_LINKS) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      expect(bridgeOpenLinkSchema.safeParse(openLink(value)).success).toBe(false);
      expect(bridgeMessageSchema.safeParse(openLink(value)).success).toBe(false);
    });
  }

  it('applies MAX_BRIDGE_LINK_URL_LENGTH to the raw and the canonical URL', () => {
    expect(bridgeOpenLinkSchema.safeParse(openLink(LONGEST_SAFE_LINK)).success).toBe(true);
    // Within `.max()`, but longer than the limit once canonicalised.
    expect(bridgeOpenLinkSchema.safeParse(openLink(OVERLONG_CANONICAL_LINK)).success).toBe(false);
    expect(bridgeOpenLinkSchema.safeParse(openLink(`${OVERLONG_CANONICAL_LINK}a`)).success).toBe(false);
  });

  it('names the rule when a URL is refused', () => {
    const result = bridgeOpenLinkSchema.safeParse(openLink('javascript:alert(1)'));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toContain(
        'Must be an absolute http(s) URL without credentials',
      );
    }
  });

  it('requires exactly a type and a url', () => {
    const malformed = [
      { type: 'curio:open-link' },
      { type: 'curio:open-link', url: '' },
      { type: 'curio:open-link', url: 42 },
      { type: 'curio:open-link', url: null },
      { type: 'curio:open-link', url: ['https://example.com/'] },
      { type: 'curio:open-link', url: 'https://example.com/', target: '_blank' },
      { type: 'curio:open-link', url: 'https://example.com/', newTab: true },
      { type: 'curio:open-window', url: 'https://example.com/' },
      { url: 'https://example.com/' },
      null,
      'https://example.com/',
    ];
    for (const message of malformed) {
      expect(bridgeOpenLinkSchema.safeParse(message).success).toBe(false);
      expect(bridgeMessageSchema.safeParse(message).success).toBe(false);
    }
  });
});
