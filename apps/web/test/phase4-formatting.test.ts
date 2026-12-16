/**
 * M26 pure helpers: presence monograms, follow banner copy, callout detection, and the
 * `/slash` command filter. Keeping these in unit tests means the E2E suite only has to prove
 * the wiring.
 */

import { describe, expect, it } from 'vitest';
import { avatarInitials, avatarTone } from '../src/components/ui/Avatar';
import { clampRatio, followBannerLabel, monogram, PRESENCE_PUBLISH_MS } from '../src/lib/follow';
import { detectCallout } from '../src/lib/callouts';
import { buildSlashItems, filterSlashItems } from '../src/components/editors/SlashCommandMenu';

describe('follow presenter helpers', () => {
  it('builds two-letter monograms from names and emails', () => {
    expect(monogram('dana.scully@example.com')).toBe('DS');
    expect(monogram('dana')).toBe('DA');
    expect(monogram('mary-jane watson')).toBe('MJ');
    expect(monogram('')).toBe('?');
  });

  it('formats the follow banner in uppercase with the stop hint', () => {
    expect(followBannerLabel('dana@example.com')).toBe('FOLLOWING DANA · STOP (ESC)');
    expect(followBannerLabel('Mary Jane')).toBe('FOLLOWING MARY JANE · STOP (ESC)');
  });

  it('clamps scroll ratios and publishes on a 200 ms cadence', () => {
    expect(clampRatio(0.42)).toBe(0.42);
    expect(clampRatio(-3)).toBe(0);
    expect(clampRatio(Number.NaN)).toBe(0);
    expect(clampRatio(9)).toBe(1);
    expect(PRESENCE_PUBLISH_MS).toBe(200);
  });
});

describe('avatar tone', () => {
  it('derives a stable tone and initials from the person', () => {
    const backgrounds = ['#c8e8ee', '#f8cebd', '#d6d6f3', '#d4ecbd', '#f2dca1'];
    const inks = ['#234a58', '#692e16', '#453a74', '#335527', '#503506'];
    for (const seed of ['ada@example.com', 'grace@example.com', 'linus@example.com', '', 'Ada Lovelace']) {
      const tone = avatarTone(seed);
      expect(avatarTone(seed), `${seed || 'empty'} is deterministic`).toEqual(tone);
      expect(backgrounds).toContain(tone.background);
      expect(inks).toContain(tone.color);
    }
    // Email matching is case- and whitespace-insensitive, like every other identity lookup.
    expect(avatarTone('ada@example.com')).toEqual(avatarTone('  ADA@example.com '));

    expect(avatarInitials('Ada Lovelace')).toBe('AL');
    expect(avatarInitials('', 'grace@example.com')).toBe('GR');
    expect(avatarInitials('   ')).toBe('?');
  });
});

describe('GFM callout detection', () => {
  it('recognises every alert kind, escaped or not', () => {
    expect(detectCallout('[!NOTE] heads up')).toBe('note');
    expect(detectCallout('\\[!TIP\\] shortcut')).toBe('tip');
    expect(detectCallout('[!WARNING] careful')).toBe('warning');
    expect(detectCallout('[!important] read this')).toBe('important');
    expect(detectCallout('[!CAUTION]')).toBe('caution');
    expect(detectCallout('[!DANGER] legacy alias')).toBe('caution');
  });

  it('ignores ordinary quotes and prose', () => {
    expect(detectCallout('plain quote')).toBeNull();
    expect(detectCallout('[link](https://example.com)')).toBeNull();
    expect(detectCallout('')).toBeNull();
  });
});

describe('slash command menu', () => {
  const items = buildSlashItems();

  it('offers every required block', () => {
    const labels = items.map((item) => item.label);
    for (const label of [
      'Heading 1',
      'Heading 2',
      'Heading 3',
      'Bullet list',
      'Numbered list',
      'Task list',
      'Callout (Note)',
      'Callout (Tip)',
      'Callout (Warning)',
      'Collapsible toggle',
      'Code block',
      'Mermaid diagram',
      'Table',
      'Image upload',
      'Horizontal rule',
    ]) {
      expect(labels).toContain(label);
    }
  });

  it('filters by label and keywords', () => {
    expect(filterSlashItems(items, 'callout').map((item) => item.id)).toEqual([
      'callout-note',
      'callout-tip',
      'callout-warning',
    ]);
    expect(filterSlashItems(items, 'h2').map((item) => item.id)).toEqual(['h2']);
    expect(filterSlashItems(items, 'nomatch-here')).toEqual([]);
    expect(filterSlashItems(items, '')).toHaveLength(items.length);
  });
});
