import { expect, test } from '@playwright/test';
import { blockExternal, clickArtifactMenuItem, createArtifact, signIn } from './helpers';

const ALL_MARKDOWN_ELEMENTS = [
  '# Heading One',
  '',
  'Paragraph with **bold**, _italic_, ~~strikethrough~~, `inlineCode()`, [External](https://example.com), and [Jump to Table](#data-table).',
  '',
  'Line one\\',
  'Line two after hard break.',
  '',
  '## Lists & Checklists',
  '',
  '- Bullet alpha',
  '- Bullet beta',
  '  - Nested child',
  '',
  '3. Ordered three',
  '4. Ordered four',
  '',
  '- [ ] Open task',
  '- [x] Completed task',
  '',
  '### Quotes & Callouts',
  '',
  '> A standard blockquote with attribution.',
  '',
  '> [!NOTE]',
  '> Informational note callout.',
  '',
  '> [!TIP]',
  '> Helpful tip callout.',
  '',
  '> [!WARNING]',
  '> Important warning callout.',
  '',
  '#### Code, Math & Diagrams',
  '',
  '```typescript',
  'export function add(a: number, b: number): number {',
  '  return a + b;',
  '}',
  '```',
  '',
  'Inline math $E = mc^2$ and display math:',
  '',
  '$$',
  '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
  '$$',
  '',
  '```mermaid',
  'flowchart LR',
  '  src[Markdown] --> out[Rendered DOM]',
  '```',
  '',
  '---',
  '',
  '## Data Table',
  '',
  '| Element | Status |',
  '| --- | --- |',
  '| Tables | Passing |',
  '| Checklists | Passing |',
  '',
  '<details><summary>Toggle details</summary>',
  '',
  'Hidden toggle body.',
  '',
  '</details>',
].join('\n');

test.describe('Complete Markdown element rendering & round-trip', () => {
  test('renders every Markdown element properly in read-only mode and preserves them across edit -> save round-trip', async ({
    page,
    context,
  }) => {
    await signIn(context, 'md-elements@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'All Markdown Elements',
      type: 'text/markdown',
      content: ALL_MARKDOWN_ELEMENTS,
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);

    const assertReadOnlyElements = async (): Promise<void> => {
      const viewer = page.getByTestId('markdown-readonly-viewer');
      await expect(viewer).toBeVisible();

      // Headings H1-H4
      await expect(viewer.locator('h1')).toContainText('Heading One');
      await expect(viewer.locator('h2').first()).toContainText('Lists & Checklists');
      await expect(viewer.locator('h3')).toContainText('Quotes & Callouts');
      await expect(viewer.locator('h4')).toContainText('Code, Math & Diagrams');

      // Inline formatting: bold, italic, strikethrough, inline code, links
      await expect(viewer.locator('strong', { hasText: 'bold' })).toBeVisible();
      await expect(viewer.locator('em', { hasText: 'italic' })).toBeVisible();
      await expect(viewer.locator('del', { hasText: 'strikethrough' })).toBeVisible();
      const inlineCode = viewer.locator(':not(pre) > code', { hasText: 'inlineCode()' });
      await expect(inlineCode).toBeVisible();
      const extLink = viewer.locator('a', { hasText: 'External' });
      await expect(extLink).toHaveAttribute('target', '_blank');
      await expect(extLink).toHaveAttribute('rel', /noopener/);
      const secLink = viewer.locator('a', { hasText: 'Jump to Table' });
      await expect(secLink).not.toHaveAttribute('target', '_blank');

      // Hard line break
      await expect(viewer.locator('br').first()).toBeAttached();

      // Bullet + nested bullet list, ordered list with start=3
      await expect(viewer.locator('ul li', { hasText: 'Bullet alpha' })).toBeVisible();
      await expect(viewer.locator('ul ul li', { hasText: 'Nested child' })).toBeVisible();
      await expect(viewer.locator('ol[start="3"] li')).toHaveText(['Ordered three', 'Ordered four']);

      // Checklists: real checkboxes (unchecked + checked) with no bullet disc
      const checkboxes = viewer.locator('input[type="checkbox"]');
      await expect(checkboxes).toHaveCount(2);
      await expect(checkboxes.nth(0)).not.toBeChecked();
      await expect(checkboxes.nth(1)).toBeChecked();
      const taskListStyle = await checkboxes
        .first()
        .evaluate((el) => getComputedStyle(el.closest('li')!).listStyleType);
      expect(taskListStyle).toBe('none');

      // Standard blockquote (with left border) + GFM callouts
      const stdQuote = viewer.locator('blockquote:not([data-callout])');
      await expect(stdQuote).toContainText('A standard blockquote');
      const quoteBorder = await stdQuote.evaluate((el) => getComputedStyle(el).borderLeftWidth);
      expect(parseFloat(quoteBorder)).toBeGreaterThanOrEqual(2);
      await expect(viewer.locator('blockquote[data-callout="note"]')).toBeVisible();
      await expect(viewer.locator('blockquote[data-callout="tip"]')).toBeVisible();
      await expect(viewer.locator('blockquote[data-callout="warning"]')).toBeVisible();

      // Syntax-highlighted code block
      await expect(viewer.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 10_000 });

      // KaTeX math (inline + display)
      await expect(viewer.locator('.katex')).toHaveCount(2, { timeout: 10_000 });

      // Embedded Mermaid diagram with pure-SVG labels
      const mermaidSvg = viewer.locator('.mermaid-figure svg').first();
      await expect(mermaidSvg).toBeVisible({ timeout: 10_000 });
      await expect(mermaidSvg).toContainText('Rendered DOM');
      await expect(mermaidSvg.locator('foreignObject')).toHaveCount(0);

      // Horizontal rule
      await expect(viewer.locator('hr')).toHaveCount(1);

      // GFM Table
      await expect(viewer.locator('table thead th')).toHaveText(['Element', 'Status']);
      await expect(viewer.locator('table tbody tr')).toHaveCount(2);

      // Collapsible <details> toggle
      const details = viewer.locator('details');
      await expect(details).toBeVisible();
      await details.locator('summary').click();
      await expect(details).toContainText('Hidden toggle body.');
    };

    // 1. Validate initial read-only rendering.
    await assertReadOnlyElements();

    // 2. Enter edit mode, make a minor edit, save v2, return to read-only, and re-validate every element!
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor).toBeVisible();
    await expect(editor.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 10_000 });

    await editor.locator('h1').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' (v2)');
    await page.getByTestId('save-named-version').click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 15_000 });
    await clickArtifactMenuItem(page, 'exit-edit-mode');

    await assertReadOnlyElements();
  });
});

/**
 * UI-1 / SEC-8: raw HTML that could restyle the app shell or impersonate its controls. Every
 * line below is a CommonMark HTML block, so `marked` passes it through verbatim and only the
 * sanitizer stands between it and the DOM. The trailing section proves GFM features survive
 * the same strict policy.
 */
const REDRESS_PAYLOAD = [
  '# Redress attempt',
  '',
  '<div style="position:fixed;inset:0;z-index:99999;background:#fff">Fixed overlay payload</div>',
  '',
  '<div class="fixed inset-0 z-50 bg-white">Tailwind overlay payload</div>',
  '',
  '<style>body{display:none}</style>',
  '',
  '<input placeholder="password">',
  '',
  '<input type="text" value="typed">',
  '',
  '<input type="checkbox">',
  '',
  '<div><input type="checkbox" disabled></div>',
  '',
  '<button type="submit">Submit payload</button>',
  '',
  '<textarea>secret payload</textarea>',
  '',
  '<select><option value="1">Option payload</option></select>',
  '',
  '<label for="pw">Password</label>',
  '',
  '<form action="/api/v1/artifacts" method="post"><fieldset><legend>Account</legend><input name="email" autofocus></fieldset></form>',
  '',
  '<iframe src="https://example.com/frame" title="frame"></iframe>',
  '',
  '<object data="https://example.com/object"></object>',
  '',
  '<embed src="https://example.com/embed">',
  '',
  '<p id="spoofed-id" class="fixed inset-0" style="background:url(javascript:alert(1));position:fixed">Styled paragraph</p>',
  '',
  '<a id="spoofed-link" class="bg-white" style="position:fixed" href="https://example.com/" target="_blank" rel="noopener">Styled link</a>',
  '',
  '<code class="language-js hljs fixed">inlineCode()</code>',
  '',
  '<span target="_blank" rel="noopener" class="hidden">stray attrs</span>',
  '',
  '## Preserved',
  '',
  '- [ ] Open task',
  '',
  '- [x] Completed task',
  '',
  '<details open><summary>Toggle details</summary>',
  '',
  'Hidden toggle body.',
  '',
  '</details>',
  '',
  '```typescript',
  'export const kept = true;',
  '```',
  '',
  'Inline math $E = mc^2$.',
  '',
  '```mermaid',
  'flowchart LR',
  '  src[Markdown] --> out[Rendered DOM]',
  '```',
  '',
  '| Left | Center |',
  '| :-- | :-: |',
  '| a | b |',
  '',
  '3. Ordered three',
].join('\n');

test.describe('Markdown HTML sanitization (UI-1, SEC-8)', () => {
  test('strips redressing HTML, utility classes and form controls without covering app chrome', async ({
    page,
    context,
  }) => {
    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await signIn(context, 'md-sanitize@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'Redress payload',
      type: 'text/markdown',
      content: REDRESS_PAYLOAD,
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/a/${slug}`);

    const viewer = page.getByTestId('markdown-readonly-viewer');
    const content = viewer.locator('.prose');
    await expect(viewer).toBeVisible();

    // GFM features render first under the strict policy; the structural checks below then
    // run against the fully decorated tree (highlight.js, KaTeX and Mermaid add classes/ids).
    await expect(content.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 10_000 });
    await expect(content.locator('.katex')).toHaveCount(1, { timeout: 10_000 });
    const mermaidSvg = content.locator('.mermaid-figure svg').first();
    await expect(mermaidSvg).toBeVisible({ timeout: 10_000 });
    await expect(mermaidSvg).toContainText('Rendered DOM');
    await expect(content.locator('ol[start="3"] li')).toHaveText('Ordered three');
    await expect(content.locator('th[align="left"]')).toHaveText('Left');
    await expect(content.locator('th[align="center"]')).toHaveText('Center');
    await expect(content.locator('h2#preserved')).toHaveText('Preserved');
    const details = content.locator('details');
    await expect(details).toHaveAttribute('open', '');
    await expect(details).toContainText('Hidden toggle body.');
    const styledLink = content.locator('a', { hasText: 'Styled link' });
    await expect(styledLink).toHaveAttribute('href', 'https://example.com/');
    await expect(styledLink).toHaveAttribute('target', '_blank');
    await expect(styledLink).toHaveAttribute('rel', /noopener/);

    // Payload text survives, but nothing that could restyle or hijack the app does. KaTeX and
    // Mermaid diagrams carry their own inline layout styles inside their rendered subtrees.
    await expect(content).toContainText('Fixed overlay payload');
    await expect(content).toContainText('Tailwind overlay payload');
    await expect(content).toContainText('Styled paragraph');
    await expect(content).toContainText('stray attrs');
    await expect(content.locator('[style]:not(.katex, .katex *, .mermaid-figure, .mermaid-figure *)')).toHaveCount(0);
    await expect(content.locator('[srcset], [formaction], [action], [autofocus], [form]')).toHaveCount(0);
    await expect(content.locator('[target]:not(a), [rel]:not(a)')).toHaveCount(0);
    // Authored ids are gone; only the app's own heading anchors and rendered diagrams keep ids.
    await expect(
      content.locator('[id]:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6):not(.mermaid-figure, .mermaid-figure *, .katex, .katex *)'),
    ).toHaveCount(0);
    // Classes survive only as `language-*` on <code>; everything else is an app decoration.
    const strayClasses = await content.evaluate((root) =>
      Array.from(root.querySelectorAll('[class]'))
        .filter(
          (node) => !node.matches('code, details, summary, blockquote') && !node.closest('pre, .katex, .mermaid-figure'),
        )
        .map((node) => `${node.tagName.toLowerCase()}.${node.getAttribute('class')}`),
    );
    expect(strayClasses).toEqual([]);
    const codeClasses = await content.evaluate((root) =>
      Array.from(root.querySelectorAll('code')).flatMap((node) => Array.from(node.classList)),
    );
    for (const token of codeClasses) {
      expect(token === 'hljs' || /^language-[a-z0-9_-]+$/i.test(token), `code class "${token}"`).toBe(true);
    }
    await expect(content.locator('code', { hasText: 'inlineCode()' })).toHaveAttribute('class', 'language-js');

    // Form controls and embedded browsing contexts never render. The only inputs left are the
    // two read-only GFM task checkboxes, reduced to type/disabled/checked.
    await expect(
      content.locator(
        'button, textarea, select, option, optgroup, fieldset, legend, label, datalist, output, dialog, template, form, iframe, object, embed, base, link, meta',
      ),
    ).toHaveCount(0);
    // The authored <style>body{display:none}</style> is gone; Mermaid's own id-scoped <style>
    // inside its rendered SVG is app output, not artifact markup.
    await expect(content.locator('style:not(.mermaid-figure *)')).toHaveCount(0);
    const checkboxes = content.locator('input');
    await expect(checkboxes).toHaveCount(2);
    for (const [index, checked] of [false, true].entries()) {
      const checkbox = checkboxes.nth(index);
      await expect(checkbox).toHaveAttribute('type', 'checkbox');
      await expect(checkbox).toBeDisabled();
      if (checked) await expect(checkbox).toBeChecked();
      else await expect(checkbox).not.toBeChecked();
      const attributes = await checkbox.evaluate((el) =>
        Array.from(el.attributes)
          .map((attr) => attr.name)
          .sort(),
      );
      expect(attributes, `checkbox ${index}`).toEqual(checked ? ['checked', 'disabled', 'type'] : ['disabled', 'type']);
    }
    // `<style>body{display:none}</style>` never reached the document and nothing loaded remotely.
    await expect(page.locator('body')).toBeVisible();
    expect(blocked).toEqual([]);

    // App chrome stays on top: the header and its More menu trigger are hit-testable at their centres.
    const header = page.locator('[data-app-header]');
    const moreButton = page.getByTestId('artifact-more-menu');
    await expect(moreButton).toBeVisible();
    for (const target of [header, moreButton]) {
      const box = await target.boundingBox();
      if (!box) throw new Error('chrome element has no layout box');
      const centre: [number, number] = [box.x + box.width / 2, box.y + box.height / 2];
      const hitInsideHeader = await page.evaluate(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit !== null && hit.closest('[data-app-header]') !== null;
      }, centre);
      expect(hitInsideHeader).toBe(true);
    }

    // The sanitized box is stacking-isolated with layout/style containment: a fixed-position
    // descendant could never escape it, even if a style attribute slipped past the sanitizer.
    const containment = await content.evaluate((root) => {
      const style = getComputedStyle(root);
      return { position: style.position, zIndex: style.zIndex, isolation: style.isolation, contain: style.contain };
    });
    expect(containment).toEqual({ position: 'relative', zIndex: '0', isolation: 'isolate', contain: 'layout style' });
  });

  test('typing "/" then Enter in the Markdown editor applies the selected formatting without leaving "/" behind', async ({
    page,
    context,
  }) => {
    await signIn(context, 'md-slash-enter@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Slash command Enter test',
      type: 'text/markdown',
      content: 'Intro paragraph\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-more-menu').click();
    await page.getByTestId('enter-edit-mode').click();

    const editor = page.getByTestId('markdown-collab-editor');
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');

    const menu = page.getByTestId('slash-menu');
    await expect(menu).toBeVisible();
    // Press Enter to pick Heading 1 (first item), then type heading text.
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    await page.keyboard.type('Fresh Heading');

    await expect(editor.locator('h1')).toHaveText('Fresh Heading');
    await expect(editor).not.toContainText('/');
  });
});
