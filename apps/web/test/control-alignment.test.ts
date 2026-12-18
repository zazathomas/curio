import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Control geometry contract: a two-tier shared control height scale (36px standard / 30px
 * compact) that keeps inputs, selects, pickers, and buttons aligned side by side, while
 * coarse-pointer devices keep 44px touch targets. Static assertions guard token declarations,
 * cascade order, and the primitive contracts that CSS alone cannot express.
 */

const read = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

const stylesRaw = read('../src/styles.css');
const touchRaw = read('../src/touch.css');
const consoleRaw = read('../src/pages/console.css');
const mainRaw = read('../src/main.tsx');
const curioSelectRaw = read('../src/components/CurioSelect.tsx');
const userEmailPickerRaw = read('../src/components/UserEmailPicker.tsx');

/** Strip comments so labels in comments never satisfy a declaration assertion. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

const styles = stripComments(stylesRaw);
const touch = stripComments(touchRaw);
const consoleCss = stripComments(consoleRaw);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extract the first declaration block for a literal selector. */
function block(css: string, selector: string): string {
  const pattern = new RegExp(`${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`);
  const match = css.match(pattern);
  if (!match?.[1]) throw new Error(`CSS block not found: ${selector}`);
  return match[1];
}

function declarations(cssBlock: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const declaration of cssBlock.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator === -1) continue;
    const name = declaration.slice(0, separator).trim();
    const value = declaration.slice(separator + 1).trim();
    if (name) result.set(name, value);
  }
  return result;
}

function prop(css: string, selector: string, name: string): string | undefined {
  return declarations(block(css, selector)).get(name);
}

function indexOfSelector(css: string, selector: string): number {
  const pattern = new RegExp(`${escapeRegExp(selector)}\\s*\\{`);
  const match = pattern.exec(css);
  if (!match) throw new Error(`CSS selector not found: ${selector}`);
  return match.index;
}

describe('shared control height tokens', () => {
  it('declares the 36px standard and 30px compact tiers in :root', () => {
    const root = declarations(block(styles, ':root'));
    expect(root.get('--control-height')).toBe('36px');
    expect(root.get('--control-height-sm')).toBe('30px');
  });

  it('overrides both tiers to 44px on phone viewports alongside [data-touch-target]', () => {
    const narrow = styles.match(/@media \(max-width: 640px\)\s*\{([\s\S]*?)\n\}/);
    expect(narrow?.[1]).toBeTruthy();
    const media = narrow?.[1] ?? '';
    const rootBlock = media.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const root = declarations(rootBlock);
    expect(root.get('--control-height')).toBe('44px');
    expect(root.get('--control-height-sm')).toBe('44px');
    expect(media).toContain('min-height: 36px;');
  });

  it('overrides both tiers to the 44px touch size under coarse pointers', () => {
    const coarse = touch.match(/@media \(any-pointer: coarse\), \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/);
    expect(coarse?.[1]).toBeTruthy();
    const media = coarse?.[1] ?? '';
    const rootBlock = media.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const root = declarations(rootBlock);
    expect(root.get('--touch-size')).toBe('44px');
    expect(root.get('--control-height')).toBe('var(--touch-size)');
    expect(root.get('--control-height-sm')).toBe('var(--touch-size)');
  });

  it('loads touch.css after styles.css so the coarse-pointer :root override wins', () => {
    const stylesImport = mainRaw.indexOf("import './styles.css'");
    const touchImport = mainRaw.indexOf("import './touch.css'");
    expect(stylesImport).toBeGreaterThan(-1);
    expect(touchImport).toBeGreaterThan(-1);
    expect(touchImport).toBeGreaterThan(stylesImport);
  });

  it('keeps custom select and controls at 44px on coarse pointers without !important', () => {
    const coarse = touch.match(/@media \(any-pointer: coarse\), \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const ruleMatch = coarse.match(
      /html :is\(\.rs-input,[^{]*\[data-curio-select\][^{]*\.curio-control[^{]*\.curio-control-sm[^{]*\)\s*\{([^}]*)\}/,
    );
    expect(ruleMatch?.[1]).toBeTruthy();
    expect(ruleMatch?.[1]).toContain('min-height: var(--touch-size);');
    expect(ruleMatch?.[0]).not.toContain('!important');
  });
});

describe('.btn control-height parity', () => {
  it('makes .btn border-box and sizes all variants on the standard tier', () => {
    expect(prop(styles, '.btn', 'box-sizing')).toBe('border-box');
    for (const selector of ['.btn-primary', '.btn-soft', '.btn-danger']) {
      expect(prop(styles, selector, 'min-height'), selector).toBe('var(--control-height)');
      expect(prop(styles, selector, 'padding'), selector).toBe('7px 14px');
    }
    expect(prop(styles, '.btn-ghost', 'min-height')).toBe('var(--control-height)');
    expect(prop(styles, '.btn-ghost', 'padding')).toBe('7px 10px');
  });

  it('styles .btn-danger with danger tokens', () => {
    expect(prop(styles, '.btn-danger', 'border-color')).toBe('var(--color-danger)');
    expect(prop(styles, '.btn-danger', 'background')).toBe('var(--color-danger)');
    expect(prop(styles, '.btn-danger', 'color')).toBe('var(--color-danger-ink)');
  });

  it('places .btn-sm after every base variant and gives it the compact tier', () => {
    const smIndex = indexOfSelector(styles, '.btn-sm');
    for (const selector of ['.btn-primary', '.btn-soft', '.btn-ghost', '.btn-danger']) {
      expect(smIndex, selector).toBeGreaterThan(indexOfSelector(styles, selector));
    }
    expect(prop(styles, '.btn-sm', 'min-height')).toBe('var(--control-height-sm)');
    expect(prop(styles, '.btn-sm', 'padding')).toBe('4px 10px');
    expect(prop(styles, '.btn-sm', 'font-size')).toBe('12px');
    expect(prop(styles, '.btn-sm', 'line-height')).toBe('1.25');
    // No later declaration re-sets .btn-sm's height back to the standard tier.
    const later = styles.slice(smIndex + '.btn-sm'.length);
    expect(later).not.toMatch(/(^|[\s,])\.btn-sm\s*\{/);
  });

  it('sizes .btn-icon and .finder on the standard tier', () => {
    expect(prop(styles, '.btn-icon', 'width')).toBe('var(--control-height)');
    expect(prop(styles, '.btn-icon', 'height')).toBe('var(--control-height)');
    expect(prop(styles, '.btn-icon', 'min-height')).toBe('var(--control-height)');
    expect(prop(styles, '.finder', 'min-height')).toBe('var(--control-height)');
  });

  it('preserves the paint-once hover transition contract for .btn-primary', () => {
    const hover = declarations(block(styles, '.btn-primary:hover:not(:disabled)'));
    expect(hover.get('filter')).toBe('brightness(1.13)');
    expect(hover.get('transition-property')).toBe(
      'background-color, border-color, color, transform',
    );
  });
});

describe('.curio-control height contract', () => {
  it('defines standard and compact classes with fixed border-box heights', () => {
    expect(prop(styles, '.curio-control', 'min-height')).toBe('var(--control-height)');
    expect(prop(styles, '.curio-control', 'height')).toBe('var(--control-height)');
    expect(prop(styles, '.curio-control', 'box-sizing')).toBe('border-box');
    expect(prop(styles, '.curio-control-sm', 'min-height')).toBe('var(--control-height-sm)');
    expect(prop(styles, '.curio-control-sm', 'height')).toBe('var(--control-height-sm)');
    expect(prop(styles, '.curio-control-sm', 'box-sizing')).toBe('border-box');
  });

  it('cascades compact after standard and relaxes button/textarea height after the base classes', () => {
    const baseIndex = indexOfSelector(styles, '.curio-control');
    const smIndex = indexOfSelector(styles, '.curio-control-sm');
    expect(smIndex).toBeGreaterThan(baseIndex);
    const buttonSelector = 'button.curio-control,\nbutton.curio-control-sm';
    const textareaSelector = 'textarea.curio-control,\ntextarea.curio-control-sm';
    expect(indexOfSelector(styles, buttonSelector)).toBeGreaterThan(smIndex);
    expect(indexOfSelector(styles, textareaSelector)).toBeGreaterThan(smIndex);
    expect(prop(styles, buttonSelector, 'height')).toBe('auto');
    expect(prop(styles, textareaSelector, 'height')).toBe('auto');
    expect(prop(styles, textareaSelector, 'resize')).toBe('vertical');
  });
});

describe('.console-input and console layout primitives', () => {
  it('uses the standard tier uniformly for text, select, date, and other native inputs', () => {
    expect(prop(consoleCss, '.console-input', 'min-height')).toBe('var(--control-height)');
    expect(prop(consoleCss, '.console-input', 'height')).toBe('var(--control-height)');
    expect(prop(consoleCss, '.console-input', 'box-sizing')).toBe('border-box');
    expect(prop(consoleCss, '.console-input', 'padding')).toBe('6px 9px');
    expect(prop(consoleCss, '.console-input', 'font-size')).toBe('13px');
    expect(prop(consoleCss, '.console-input', 'line-height')).toBe('1.35');
  });

  it('keeps textarea.console-input auto-height with vertical resize after the fixed-height rule', () => {
    expect(indexOfSelector(consoleCss, 'textarea.console-input')).toBeGreaterThan(
      indexOfSelector(consoleCss, '.console-input'),
    );
    expect(prop(consoleCss, 'textarea.console-input', 'height')).toBe('auto');
    expect(prop(consoleCss, 'textarea.console-input', 'min-height')).toBe('5.5rem');
    expect(prop(consoleCss, 'textarea.console-input', 'resize')).toBe('vertical');
  });

  it('aligns the field-action row and command strip with standard controls', () => {
    const row = declarations(block(consoleCss, '.console-input-action'));
    expect(row.get('display')).toBe('flex');
    expect(row.get('flex-wrap')).toBe('wrap');
    expect(row.get('align-items')).toBe('center');
    expect(row.get('gap')).toBe('8px');
    expect(prop(consoleCss, '.console-command', 'min-height')).toBe('var(--control-height)');
    expect(prop(consoleCss, '.console-command', 'display')).toBe('inline-flex');
    expect(prop(consoleCss, '.console-command', 'align-items')).toBe('center');
  });
});

describe('.console-table audit alignment contracts', () => {
  it('shares a consistent 18px line box and keeps inline pills compact', () => {
    expect(prop(consoleCss, '.console-table', 'line-height')).toBe('1.5');
    const pill = declarations(block(consoleCss, '.console-table .console-pill'));
    expect(pill.get('padding')).toBe('1px 6px');
    expect(pill.get('line-height')).toBe('1.3');
  });

  it('styles table disclosure toggles flush with cell text', () => {
    const toggle = declarations(block(consoleCss, '.console-table-toggle'));
    expect(toggle.get('display')).toBe('inline');
    expect(toggle.get('padding')).toBe('0');
    expect(toggle.get('border')).toBe('0');
    expect(toggle.get('font-family')).toBe('var(--font-mono)');
    expect(toggle.get('cursor')).toBe('pointer');
    const hover = declarations(block(consoleCss, '.console-table-toggle:hover'));
    expect(hover.get('color')).toBe('var(--color-primary)');
  });

  it('renders multiline detail blocks as uncentered block boxes without overriding utilities', () => {
    const codeBlock = declarations(block(consoleCss, '.console-code-block'));
    expect(codeBlock.get('display')).toBe('block');
    expect(codeBlock.get('box-sizing')).toBe('border-box');
    expect(codeBlock.get('width')).toBe('100%');
    expect(codeBlock.has('align-items')).toBe(false);
    expect(codeBlock.has('margin')).toBe(false);
    expect(codeBlock.has('max-height')).toBe(false);
    expect(codeBlock.has('overflow')).toBe(false);
    expect(prop(consoleCss, 'pre.console-code-block', 'white-space')).toBe('pre-wrap');
    // Single-line command strips keep their flex-centered control height.
    expect(prop(consoleCss, '.console-command', 'display')).toBe('inline-flex');
    expect(prop(consoleCss, '.console-command', 'align-items')).toBe('center');
  });
});

describe('CurioSelect and UserEmailPicker control contracts', () => {
  it('gives CurioSelect a size prop, touch marker, and tier-specific classes', () => {
    expect(curioSelectRaw).toContain("size?: 'default' | 'sm'");
    expect(curioSelectRaw).toContain("size = 'default'");
    expect(curioSelectRaw).toContain('data-curio-select=""');
    expect(curioSelectRaw).toContain('box-border min-h-[var(--control-height)] px-2.5 py-1.5');
    expect(curioSelectRaw).toContain('text-[13px] leading-[1.35]');
    expect(curioSelectRaw).toContain('box-border min-h-[var(--control-height-sm)] px-2 py-1 text-xs');
    expect(curioSelectRaw).toContain('leading-[1.25]');
  });

  it('sizes the UserEmailPicker combobox input to the standard control height', () => {
    expect(userEmailPickerRaw).toContain(
      'box-border h-[var(--control-height)] min-h-[var(--control-height)]',
    );
    expect(userEmailPickerRaw).toContain('px-2.5 py-1.5 font-mono text-[13px] leading-[1.35]');
    expect(userEmailPickerRaw).toContain('border-[var(--color-danger)]');
    expect(userEmailPickerRaw).toContain('border-[var(--color-line-strong)]');
    expect(userEmailPickerRaw).toContain('disabled:opacity-60');
  });
});
