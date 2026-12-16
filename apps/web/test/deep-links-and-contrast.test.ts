import { describe, expect, it } from 'vitest';
import {
  columnIndexFromLetters,
  columnLetters,
  formatLineRange,
  formatSheetRef,
  parseLineRange,
  parseSheetRef,
  readActivityFilter,
  readArtifactLink,
  readJsonMode,
  readReviewLink,
  sameParams,
  sheetRefContains,
  withParam,
  writeArtifactLink,
  writeReviewLink,
} from '../src/lib/deepLinks';
import { adaptiveEdge, contrastRatio, parseColor } from '../src/lib/contrastEdge';
import { guideStepFromParam, GUIDE_STEP_IDS } from '../src/components/guideSteps';

const q = (s: string) => new URLSearchParams(s);

describe('artifact page links', () => {
  it('reads views, panes, focus and source, including the legacy flags', () => {
    expect(readArtifactLink(q('view=checks&pane=history&focus=1&source=1'))).toEqual({ view: 'checks', pane: 'history', focus: true, source: true });
    expect(readArtifactLink(q('proposals=1')).view).toBe('review');
    expect(readArtifactLink(q('share=1')).view).toBe('share');
    // Unknown values degrade to the default view, never an error.
    expect(readArtifactLink(q('view=admin&pane=secrets&focus=yes'))).toEqual({ view: null, pane: null, focus: false, source: false });
  });

  it('writes only non-defaults, drops legacy flags and the keys of a closed view, keeps the rest', () => {
    const next = writeArtifactLink(q('share=1&card=c1&tab=merged&compare=changes&filter=comment&view=review&proposal=p1'), {
      view: null,
      pane: null,
      focus: false,
      source: false,
    });
    expect(next.toString()).toBe('card=c1');
    expect(writeArtifactLink(q('json=tree'), { view: 'activity', pane: 'comments', focus: true, source: false }).toString()).toBe(
      'json=tree&view=activity&pane=comments&focus=1',
    );
    // An exact-target proposal link (no review view in the URL) is left alone.
    expect(writeArtifactLink(q('proposal=p9'), { view: null, pane: null, focus: false, source: false }).get('proposal')).toBe('p9');
  });

  it('round-trips review tabs, comparison and the selected proposal', () => {
    expect(readReviewLink(q('tab=superseded&compare=changes'))).toEqual({ tab: 'superseded', compare: 'changes' });
    expect(readReviewLink(q('tab=nope&compare=side'))).toEqual({ tab: null, compare: null });
    expect(writeReviewLink(q('view=review'), { tab: 'open', compare: 'both', proposal: null }).toString()).toBe('view=review');
    expect(writeReviewLink(q('view=review'), { tab: 'all', compare: 'proposed', proposal: 'p1' }).toString()).toBe(
      'view=review&tab=all&compare=proposed&proposal=p1',
    );
  });

  it('reads activity filters and JSON modes with safe defaults', () => {
    expect(readActivityFilter(q('filter=comment'))).toBe('comment');
    expect(readActivityFilter(q('filter=<script>'))).toBe('all');
    expect(readJsonMode(q('json=tree'))).toBe('tree');
    expect(readJsonMode(q(''))).toBe('raw');
    expect(withParam(q('board=list'), 'board', 'kanban', 'kanban').toString()).toBe('');
    expect(sameParams(q('a=1&b=2'), q('b=2&a=1'))).toBe(true);
  });

  it('names guide steps', () => {
    expect(GUIDE_STEP_IDS).toEqual(['connect', 'publish', 'review', 'invite']);
    expect(guideStepFromParam('review')).toBe(2);
    expect(guideStepFromParam('bogus')).toBeNull();
  });
});

describe('hash references', () => {
  it('parses and formats line ranges', () => {
    expect(parseLineRange('#L12')).toEqual({ start: 12, end: 12 });
    expect(parseLineRange('#L20-L12')).toEqual({ start: 12, end: 20 });
    expect(parseLineRange('#L3-9')).toEqual({ start: 3, end: 9 });
    expect(parseLineRange('#L0')).toBeNull();
    expect(parseLineRange('#heading')).toBeNull();
    expect(formatLineRange(4)).toBe('#L4');
    expect(formatLineRange(9, 4)).toBe('#L4-L9');
  });

  it('converts spreadsheet column letters', () => {
    expect(columnIndexFromLetters('A')).toBe(0);
    expect(columnIndexFromLetters('Z')).toBe(25);
    expect(columnIndexFromLetters('AA')).toBe(26);
    expect(columnLetters(27)).toBe('AB');
    expect(columnIndexFromLetters('A1')).toBeNull();
  });

  it('parses cells, rows, columns and (normalized) ranges, and rejects junk', () => {
    expect(parseSheetRef('#B4')).toEqual({ kind: 'cell', row: 3, col: 1 });
    expect(parseSheetRef('#row-5')).toEqual({ kind: 'row', row: 4 });
    expect(parseSheetRef('#col-c')).toEqual({ kind: 'col', col: 2 });
    expect(parseSheetRef('#D6:B2')).toEqual({ kind: 'range', row: 1, col: 1, row2: 5, col2: 3 });
    for (const bad of ['#', '#A0', '#row-0', '#B2:C3:D4', '#%E0%A4%A', '#javascript:alert(1)', `#${'A'.repeat(40)}`]) {
      expect(parseSheetRef(bad)).toBeNull();
    }
    for (const ref of ['#B4', '#row-5', '#col-C', '#B2:D6']) expect(formatSheetRef(parseSheetRef(ref)!)).toBe(ref);
  });

  it('knows which cells a reference covers', () => {
    const range = parseSheetRef('#B2:C3');
    expect(sheetRefContains(range, 1, 1)).toBe(true);
    expect(sheetRefContains(range, 2, 2)).toBe(true);
    expect(sheetRefContains(range, 3, 2)).toBe(false);
    expect(sheetRefContains(parseSheetRef('#col-B'), 99, 1)).toBe(true);
    expect(sheetRefContains(parseSheetRef('#row-3'), 2, 7)).toBe(true);
    expect(sheetRefContains(null, 0, 0)).toBe(false);
  });
});

describe('adaptive contrast edge', () => {
  it('parses computed and hex colours', () => {
    expect(parseColor('rgb(255, 255, 255)')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor('#0d1117')).toMatchObject({ r: 13, g: 17, b: 23 });
    expect(parseColor('nonsense')).toBeNull();
    expect(contrastRatio(parseColor('#fff')!, parseColor('#000')!)).toBeCloseTo(21, 0);
  });

  it('adds an edge only when the artifact blends into its surroundings', () => {
    // White app on the light theme's page.
    expect(adaptiveEdge('rgb(255, 255, 255)', 'rgb(251, 252, 254)')).toBe('on-light');
    // Navy deck on the dark theme's page.
    expect(adaptiveEdge(['rgb(38, 44, 94)', 'rgb(18, 21, 45)'], 'rgb(13, 17, 23)')).toBe('on-dark');
    // Enough contrast: nothing changes.
    expect(adaptiveEdge('rgb(18, 73, 67)', 'rgb(251, 252, 254)')).toBeNull();
    expect(adaptiveEdge('rgb(255, 255, 255)', 'rgb(13, 17, 23)')).toBeNull();
    // Transparent artifacts blend by design.
    expect(adaptiveEdge('transparent', 'rgb(255, 255, 255)')).toBeNull();
  });

  it('lets the weakest gradient stop decide, and treats exact matches as seamless only when asked', () => {
    expect(adaptiveEdge(['rgb(200, 30, 30)', 'rgb(14, 18, 24)'], 'rgb(13, 17, 23)')).toBe('on-dark');
    expect(adaptiveEdge('rgb(251, 252, 254)', 'rgb(251, 252, 254)')).toBeNull();
    expect(adaptiveEdge('rgb(255, 255, 255)', 'rgb(255, 255, 255)', { seamlessIsIntentional: false })).toBe('on-light');
  });
});
