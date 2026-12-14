/**
 * Slide comparison for a slides proposal (`src/lib/slideComparison.ts`): the two decks are aligned
 * around their unchanged slides so an insertion or a removal never shifts the rest of the deck,
 * the alignment becomes rows with collapsed unchanged runs, the wire payload is read defensively,
 * and the rows are planned against a thumbnail budget so the DOM work stays bounded. The drawer
 * and component wiring is pinned as source-level invariants in the style of `review-targets.test.ts`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SLIDE_THUMBNAIL_PAGE,
  alignSlides,
  groupSlideChanges,
  parseSlideComparison,
  planSlideRows,
  slideChangeLabel,
  slideThumbnailLabel,
  type SlideChange,
  type SlideDiffSlide,
} from '../src/lib/slideComparison';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

function slide(index: number, text: string, key = text, extra: Partial<SlideDiffSlide> = {}): SlideDiffSlide {
  return { index, markdown: text, notes: null, key, truncated: false, notes_truncated: false, ...extra };
}

function decks(base: string[], staged: string[]): { base: SlideDiffSlide[]; staged: SlideDiffSlide[] } {
  return {
    base: base.map((text, i) => slide(i + 1, text)),
    staged: staged.map((text, i) => slide(i + 1, text)),
  };
}

/** Compact view of an alignment: `=b2/s2`, `~b2/s2`, `+s1`, `-b3`. */
function shape(changes: SlideChange[]): string[] {
  return changes.map((change) => {
    switch (change.kind) {
      case 'unchanged':
        return `=${change.base.index}/${change.staged.index}`;
      case 'changed':
        return `~${change.base.index}/${change.staged.index}`;
      case 'added':
        return `+${change.staged.index}`;
      case 'removed':
        return `-${change.base.index}`;
    }
  });
}

describe('alignSlides', () => {
  it('marks an identical deck unchanged and pairs an edited slide with its own number', () => {
    const same = decks(['A', 'B', 'C'], ['A', 'B', 'C']);
    expect(shape(alignSlides(same.base, same.staged))).toEqual(['=1/1', '=2/2', '=3/3']);

    const edited = decks(['A', 'B', 'C'], ['A', 'B2', 'C']);
    expect(shape(alignSlides(edited.base, edited.staged))).toEqual(['=1/1', '~2/2', '=3/3']);
  });

  it('keeps every slide in place when one is inserted at the start or removed in the middle', () => {
    const inserted = decks(['A', 'B', 'C'], ['X', 'A', 'B', 'C']);
    const aligned = alignSlides(inserted.base, inserted.staged);
    // Each side keeps its own numbering: the unchanged slides are base 1–3 and staged 2–4.
    expect(shape(aligned)).toEqual(['+1', '=1/2', '=2/3', '=3/4']);
    // The unchanged slides keep their base numbers and stay paired with the same text: nothing
    // after the insertion was mistaken for a change.
    expect(aligned[1]).toMatchObject({ kind: 'unchanged', base: { index: 1, markdown: 'A' }, staged: { index: 2, markdown: 'A' } });
    expect(aligned[3]).toMatchObject({ kind: 'unchanged', base: { index: 3, markdown: 'C' }, staged: { index: 4, markdown: 'C' } });

    const removed = decks(['A', 'B', 'C', 'D'], ['A', 'D']);
    expect(shape(alignSlides(removed.base, removed.staged))).toEqual(['=1/1', '-2', '-3', '=4/2']);
  });

  it('pairs edits positionally inside one divergent block and keeps the unchanged slide between them', () => {
    const mixed = decks(['A', 'B', 'C', 'D'], ['A', 'B2', 'X', 'C', 'D2']);
    const aligned = alignSlides(mixed.base, mixed.staged);
    expect(shape(aligned)).toEqual(['=1/1', '~2/2', '+3', '=3/4', '~4/5']);
    expect(aligned[1]).toMatchObject({ kind: 'changed', base: { markdown: 'B' }, staged: { markdown: 'B2' } });
    expect(aligned[2]).toMatchObject({ kind: 'added', base: null, staged: { markdown: 'X', index: 3 } });
    expect(aligned[4]).toMatchObject({ kind: 'changed', base: { index: 4 }, staged: { index: 5 } });
  });

  it('handles more removals than additions (and the reverse) without inventing pairs', () => {
    const shrunk = decks(['A', 'B', 'C', 'D'], ['A', 'B2', 'D']);
    expect(shape(alignSlides(shrunk.base, shrunk.staged))).toEqual(['=1/1', '~2/2', '-3', '=4/3']);

    const grew = decks(['A', 'B', 'C'], ['A', 'B2', 'X', 'Y', 'C']);
    expect(shape(alignSlides(grew.base, grew.staged))).toEqual(['=1/1', '~2/2', '+3', '+4', '=3/5']);
  });

  it('resolves repeated slides deterministically through the common ends', () => {
    // Two identical "A" slides and a shared tail: the tail is matched first, the extra A is the removal.
    const repeated = decks(['A', 'A', 'B'], ['A', 'B']);
    expect(shape(alignSlides(repeated.base, repeated.staged))).toEqual(['=1/1', '-2', '=3/2']);

    const bothEmpty = decks([], []);
    expect(alignSlides(bothEmpty.base, bothEmpty.staged)).toEqual([]);
  });

  it('compares by the server key when present and by normalized text otherwise', () => {
    // Same text, different key (the text was cut): still different slides.
    const byKey = alignSlides([slide(1, 'x', 'k1')], [slide(1, 'x', 'k2')]);
    expect(shape(byKey)).toEqual(['~1/1']);
    // No key: CRLF and surrounding blanks do not make a slide "changed".
    const byText = alignSlides([slide(1, 'A\r\nB', '')], [slide(1, 'A\nB', '')]);
    expect(shape(byText)).toEqual(['=1/1']);
    // Notes take part in equality, and the fallback pair is unambiguous: a multiline note makes the
    // naive `markdown + "\n" + notes` join collide ("x" + "y\nz" vs "x\ny" + "z").
    const notes = alignSlides([slide(1, 'A', '', { notes: 'say this' })], [slide(1, 'A', '', { notes: 'say that' })]);
    expect(shape(notes)).toEqual(['~1/1']);
    const pair = alignSlides([slide(1, 'x', '', { notes: 'y\nz' })], [slide(1, 'x\ny', '', { notes: 'z' })]);
    expect(shape(pair)).toEqual(['~1/1']);
    const sameNotes = alignSlides([slide(1, 'A', '', { notes: 'b' })], [slide(1, 'A', '', { notes: 'b' })]);
    expect(shape(sameNotes)).toEqual(['=1/1']);
  });

  it('stays bounded on the largest decks the server delivers', () => {
    const size = 200;
    const base = Array.from({ length: size }, (_, i) => slide(i + 1, `b${i}`));
    const staged = Array.from({ length: size }, (_, i) => slide(i + 1, i % 2 === 0 ? `b${i}` : `s${i}`));
    const started = Date.now();
    const aligned = alignSlides(base, staged);
    expect(Date.now() - started).toBeLessThan(2_000);
    const unchanged = aligned.filter((change) => change.kind === 'unchanged').length;
    const changed = aligned.filter((change) => change.kind === 'changed').length;
    expect(unchanged).toBe(100);
    expect(changed).toBe(100);
    expect(aligned).toHaveLength(unchanged + changed);
  });
});

describe('groupSlideChanges', () => {
  it('collapses consecutive unchanged slides into one run and keeps every change as its own row', () => {
    const mixed = decks(['A', 'B', 'C', 'D', 'E'], ['A', 'B2', 'X', 'C', 'D', 'E']);
    const rows = groupSlideChanges(alignSlides(mixed.base, mixed.staged));
    expect(rows.map((row) => (row.kind === 'change' ? row.change.kind : `run:${row.slides.length}`))).toEqual([
      'run:1',
      'changed',
      'added',
      'run:3',
    ]);
    const run = rows[3];
    if (run.kind !== 'unchanged-run') throw new Error('expected a run');
    expect(run.slides.map((pair) => [pair.base.index, pair.staged.index])).toEqual([
      [3, 4],
      [4, 5],
      [5, 6],
    ]);
    expect(run.slides[0]?.base.markdown).toBe('C');
  });

  it('returns no rows for an empty alignment', () => {
    expect(groupSlideChanges([])).toEqual([]);
  });
});

describe('labels', () => {
  const mixed = decks(['A', 'B', 'C'], ['A', 'B2', 'C', 'X']);
  const [first, second, third, fourth] = alignSlides(mixed.base, mixed.staged);

  it('names each change by what happened and the slide it concerns', () => {
    expect(first && slideChangeLabel(first)).toBe('Slide 1 unchanged');
    expect(second && slideChangeLabel(second)).toBe('Slide 2 edited');
    expect(fourth && slideChangeLabel(fourth)).toBe('Slide 4 added');
    expect(slideChangeLabel({ kind: 'removed', base: slide(3, 'C'), staged: null })).toBe('Slide 3 removed');
    expect(third && slideThumbnailLabel('base', third.base, 1)).toBe('Before · base v1 · slide 3');
    expect(third && slideThumbnailLabel('staged', third.staged, 1)).toBe('After · proposal · slide 3');
    // An addition has no "before" and a removal no "after": the empty side says so.
    expect(fourth && slideThumbnailLabel('base', null, 1)).toBe('Before · base v1 · no slide');
    expect(slideThumbnailLabel('staged', null, 7)).toBe('After · proposal · no slide');
  });
});

describe('parseSlideComparison', () => {
  const ok = {
    status: 'ok',
    proposal: { id: 'p1' },
    from: { version: 1, content_sha256: 'a' },
    to: { version: 1, content_sha256: 'b' },
    base: { count: 2, truncated: false, slides: [slide(1, 'A'), slide(2, 'B')] },
    staged: { count: 2, truncated: false, slides: [slide(1, 'A'), slide(2, 'B2')] },
  };

  it('reads an ok payload and derives truncation from the delivered count', () => {
    expect(parseSlideComparison(ok)).toEqual({
      status: 'ok',
      from: { version: 1, content_sha256: 'a' },
      to: { version: 1, content_sha256: 'b' },
      base: { count: 2, truncated: false, slides: ok.base.slides },
      staged: { count: 2, truncated: false, slides: ok.staged.slides },
    });
    const cut = parseSlideComparison({
      ...ok,
      base: { count: 205, truncated: false, slides: ok.base.slides },
    });
    expect(cut).toMatchObject({ status: 'ok', base: { count: 205, truncated: true } });
  });

  it('drops slides that are not slide-shaped instead of rendering them', () => {
    const parsed = parseSlideComparison({
      ...ok,
      base: {
        count: 4,
        truncated: false,
        slides: [slide(1, 'A'), { index: 0, markdown: 'zero' }, { markdown: 'no index' }, null, 'text', slide(2, 'B', 'k', { truncated: true })],
      },
    });
    expect(parsed?.status).toBe('ok');
    if (parsed?.status !== 'ok') return;
    expect(parsed.base.slides.map((entry) => entry.index)).toEqual([1, 2]);
    expect(parsed.base.slides[1]).toMatchObject({ truncated: true, notes_truncated: false });
    // A note cut by the server is flagged apart from a Markdown cut, and absent flags read as false.
    expect(parsed.base.slides[0]).toMatchObject({ truncated: false, notes_truncated: false });
    const cutNote = parseSlideComparison({
      ...ok,
      base: { count: 1, truncated: false, slides: [{ ...slide(1, 'A'), notes_truncated: true }] },
    });
    if (cutNote?.status !== 'ok') throw new Error('expected an ok comparison');
    expect(cutNote.base.slides[0]?.notes_truncated).toBe(true);
  });

  it('reads an unavailable answer and refuses anything else', () => {
    expect(parseSlideComparison({ status: 'unavailable', reason: 'base_missing', message: 'Gone.' })).toEqual({
      status: 'unavailable',
      reason: 'base_missing',
      message: 'Gone.',
    });
    expect(parseSlideComparison({ status: 'unavailable', reason: 'bundle' })).toEqual({
      status: 'unavailable',
      reason: 'bundle',
      message: 'Slides could not be compared.',
    });
    for (const junk of [null, undefined, 'ok', {}, { status: 'nope' }, { status: 'unavailable' }, { status: 'unavailable', message: 'x' }]) {
      expect(parseSlideComparison(junk)).toBeNull();
    }
    expect(parseSlideComparison({ ...ok, from: { version: '1' } })).toBeNull();
    expect(parseSlideComparison({ ...ok, to: null })).toBeNull();
    expect(parseSlideComparison({ ...ok, base: undefined, staged: undefined })).toMatchObject({
      status: 'ok',
      base: { slides: [] },
    });
  });
});

describe('planSlideRows', () => {
  const deck = decks(['A', 'B', 'C', 'D', 'E'], ['A', 'B2', 'C', 'X', 'D', 'E']);
  const rows = groupSlideChanges(alignSlides(deck.base, deck.staged));
  // rows: run(1) · changed(2 thumbnails) · run(1) · added(1) · run(2)

  it('lists every row while the budget lasts and counts what it defers', () => {
    const plan = planSlideRows(rows, 16);
    expect(plan.rows.map((entry) => (entry.row.kind === 'change' ? entry.row.change.kind : `run:${entry.thumbnails}`))).toEqual([
      'run:0',
      'changed',
      'run:0',
      'added',
      'run:0',
    ]);
    expect(plan.deferred).toBe(0);
  });

  it('shows a change whole or not at all and defers the rest with an exact count', () => {
    const plan = planSlideRows(rows, 1);
    // The free collapsed run is listed; the edited slide needs two thumbnails and is deferred whole.
    expect(plan.rows.map((entry) => (entry.row.kind === 'change' ? entry.row.change.kind : 'run'))).toEqual(['run']);
    expect(plan.deferred).toBe(3);
    expect(planSlideRows(rows, 2).deferred).toBe(1);
    expect(planSlideRows(rows, 3).deferred).toBe(0);
  });

  it('gives an expanded unchanged run only the thumbnails the budget has left', () => {
    const expanded = new Set([4]);
    const plan = planSlideRows(rows, 4, expanded);
    const run = plan.rows[4];
    expect(run?.row.kind).toBe('unchanged-run');
    expect(run?.thumbnails).toBe(1);
    expect(plan.deferred).toBe(1);
    expect(planSlideRows(rows, 16, expanded).deferred).toBe(0);
    // A collapsed run costs nothing: with no budget at all the leading run is still listed, and
    // everything from the first unaffordable change on waits for "Show more" (counted exactly).
    const spent = planSlideRows(rows, 0, new Set());
    expect(spent.rows.map((entry) => entry.row.kind)).toEqual(['unchanged-run']);
    expect(spent.deferred).toBe(3);
  });

  it('pages by the thumbnail budget the component starts with', () => {
    expect(SLIDE_THUMBNAIL_PAGE).toBeGreaterThanOrEqual(8);
    const long = groupSlideChanges(
      alignSlides(
        Array.from({ length: 40 }, (_, i) => slide(i + 1, `b${i}`)),
        Array.from({ length: 40 }, (_, i) => slide(i + 1, `s${i}`)),
      ),
    );
    const first = planSlideRows(long, SLIDE_THUMBNAIL_PAGE);
    expect(first.rows).toHaveLength(SLIDE_THUMBNAIL_PAGE / 2);
    expect(first.deferred).toBe(80 - SLIDE_THUMBNAIL_PAGE);
  });
});

/* ------------------------------------------------------------------ */
/* Wiring: drawer, comparison component, thumbnail                    */
/* ------------------------------------------------------------------ */

describe('slide comparison wiring', () => {
  it('shows the slide comparison only for slide decks, keyed per proposal, and keeps the source diff', () => {
    const drawer = read('src/components/ProposalsDrawer.tsx');
    expect(drawer).toContain("import { SlideProposalDiff } from './SlideProposalDiff';");
    expect(drawer).toContain("import { SLIDES_MIME } from '../lib/slideComparison';");
    expect(drawer).toContain('artifactType: result.artifact_type ?? null,');
    // One instance per selected proposal: its in-flight read is discarded with the instance.
    expect(drawer).toContain('<SlideProposalDiff key={active.id} slug={slug} proposalId={active.id} onAvailability={setAvailability} />');
    expect(drawer.match(/data-testid="proposal-diff"/g)?.length).toBe(2);
    expect(drawer).toContain('data-testid="proposal-source-diff"');
    expect(drawer).toContain('Source diff · +{diff.additions} −{diff.deletions}');
  });

  it('reads the exact proposal through the permission-checked route and drops late responses', () => {
    const component = read('src/components/SlideProposalDiff.tsx');
    expect(component).toContain('api.proposalSlideDiff(slug, proposalId)');
    expect(component).toContain('const parsed = parseSlideComparison(payload);');
    expect(component).toContain('if (cancelled) return;');
    // Every cancel check is preceded by the effect's own flag being armed.
    const effect = component.slice(component.indexOf('api.proposalSlideDiff(slug, proposalId)'), component.indexOf('const rows = useMemo('));
    expect(effect.match(/if \(cancelled\) return;/g)?.length).toBe(2);
    expect(component).toContain('}, [slug, proposalId]);');
    expect(component).toContain('data-testid="slide-comparison-unavailable"');
    expect(component).toContain('data-testid="slide-comparison-truncated"');
    expect(component).toContain('data-testid="slide-change-row" data-kind={change.kind}');
    expect(component).toContain('data-testid="slide-unchanged-run"');
    // Unchanged runs render their thumbnails only while open, within the planned budget.
    expect(component).toContain('{isOpen ? (');
    expect(component).toContain('slides.slice(0, planned.thumbnails)');
    expect(component).toContain('setBudget((current) => current + SLIDE_THUMBNAIL_PAGE)');
    // The Markdown parser load is also cancelled, and only visible thumbnails are parsed.
    const parser = component.slice(component.indexOf('function useSlideHtml('));
    expect(parser).toContain('if (cancelled) return;');
    expect(parser).toContain("const { marked } = await import('marked');");
  });

  it('renders thumbnails through the single sanitizer, scaled and inert', () => {
    const thumbnail = read('src/components/viewers/SlideThumbnail.tsx');
    expect(thumbnail).toContain("import { renderSanitizedInto } from '../../lib/safeDom';");
    expect(thumbnail).toContain('renderSanitizedInto(body, html);');
    expect(thumbnail).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    expect(thumbnail).toContain('data-testid="slide-thumbnail"');
    expect(thumbnail).toContain('data-side={side}');
    expect(thumbnail).toContain('data-slide-index={slideIndex ?? undefined}');
    expect(thumbnail).toContain('inert');
    expect(thumbnail).toContain('role="img"');
    expect(thumbnail).toContain('aria-label={label}');
    expect(read('src/components/SlideProposalDiff.tsx')).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    expect(read('src/lib/api.ts')).toContain('`/api/v1/artifacts/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}/slide-diff`');
  });
});
