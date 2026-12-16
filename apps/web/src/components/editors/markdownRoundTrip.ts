/**
 * Serialization repair for the TipTap Markdown editors (P1 #1).
 *
 * `@tiptap/markdown` backslash-escapes every markdown-significant character in a text node
 * (`escapeMarkdownSyntax`: `\ ` `` ` `` `*` `_` `[` `]` `~`) and entity-encodes `& < >` so the
 * output cannot be re-read as formatting. That is right for prose and wrong for the two literal
 * mini-languages Curio keeps inside Markdown text:
 *
 *   `$$\int_0^1 x^2 \, dx = \frac{1}{3}$$`  →  `$$\\int\_0^1 x^2 \, dx = \\frac{1}{3}$$`
 *   `> [!NOTE]`                            →  `> \[!NOTE\]`
 *
 * The first no longer renders as math (KaTeX sees `\\int\_0^1`) and the second stops being a GFM
 * alert. `restoreMarkdownLiterals` inverts exactly that encoding inside those spans, so typing in
 * the WYSIWYG editor and saving cannot rewrite them.
 *
 * Fenced blocks, inline code spans and link destinations are copied verbatim: the serializer
 * never escapes those, so a `\_` inside a code sample is the author's own character.
 */

/** The escape set of `escapeMarkdownSyntax`, inverted: `\_` → `_`, `\\` → `\`, … */
export function restoreEscapedLiterals(text: string): string {
  return text.replace(/\\([\\`*_[\]~])/g, '$1');
}

/** `encodeHtmlEntities` of `@tiptap/core`, inverted for the three characters it rewrites. */
export function restoreEscapedEntities(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Everything the serializer did to a math span (`escape(encode(text))`), undone. */
function restoreMathLiterals(body: string): string {
  return restoreEscapedEntities(restoreEscapedLiterals(body));
}

/** One `$$…$$` or `$…$` span; the block alternative is first so it always wins a tie. */
const MATH_SPAN_RE = /\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$/g;

/** Restore literals inside inline and display math, leaving the delimiters and prose intact. */
export function restoreMathSpans(markdown: string): string {
  return markdown.replace(
    MATH_SPAN_RE,
    (match: string, block: string | undefined, inline: string | undefined) => {
      if (block !== undefined) return `$$${restoreMathLiterals(block)}$$`;
      if (inline !== undefined) return `$${restoreMathLiterals(inline)}$`;
      return match;
    },
  );
}

/** A blockquote line that started as a GFM alert marker and was escaped by the serializer. */
const ESCAPED_ALERT_RE = /^([ \t]*>[ \t]*)\\\[!([A-Z][A-Z0-9_-]*)\\\]/gm;

/** Restore `> \[!NOTE\]` to `> [!NOTE]` so `detectCallout` still recognises the alert. */
export function restoreAlertMarkers(markdown: string): string {
  return markdown.replace(ESCAPED_ALERT_RE, (_match, prefix: string, kind: string) => `${prefix}[!${kind}]`);
}

/**
 * Regions the serializer copies verbatim, so they must not be rewritten here: fenced blocks (an
 * unclosed fence runs to the end), inline code spans, and `](…)` link destinations.
 */
const LITERAL_REGION =
  /(^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:(?:^[ \t]*(?:```|~~~)[ \t]*$)|(?![\s\S])))|(`+[^`\n]*`+)|(\]\([^)\n]*\))/gm;

function restoreProse(markdown: string): string {
  return restoreAlertMarkers(restoreMathSpans(markdown));
}

/**
 * The Markdown to save for editor content that `@tiptap/markdown` just serialized: math and alert
 * markers read back exactly as the author wrote them, and code stays byte-for-byte.
 */
export function restoreMarkdownLiterals(markdown: string): string {
  const out: string[] = [];
  let last = 0;
  for (const match of markdown.matchAll(LITERAL_REGION)) {
    const start = match.index ?? 0;
    out.push(restoreProse(markdown.slice(last, start)));
    out.push(match[0]);
    last = start + match[0].length;
  }
  out.push(restoreProse(markdown.slice(last)));
  return out.join('');
}
