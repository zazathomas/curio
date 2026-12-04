import { describe, expect, it } from 'vitest';
import { validateBundle, validateBundlePath, validatePayloadSize, validateTextEncoding } from '@curio/shared';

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
