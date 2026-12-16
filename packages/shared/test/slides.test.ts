import { describe, expect, it } from 'vitest';
import { splitSlides, withSlideNotes } from '../src/slides.js';

const MARP_DECK = [
  '---',
  'marp: true',
  'theme: curio',
  'paginate: true',
  '---',
  '',
  '# Opening',
  '',
  'First slide body.',
  '',
  '---',
  '',
  '# Second',
  '',
  'Second slide body.',
  '',
].join('\n');

describe('splitSlides frontmatter handling', () => {
  it('never turns Marp YAML frontmatter into a blank slide plus a YAML slide', () => {
    const slides = splitSlides(MARP_DECK);
    expect(slides.map((slide) => slide.index)).toEqual([1, 2]);
    expect(slides[0]?.markdown).toBe('# Opening\n\nFirst slide body.');
    expect(slides[1]?.markdown).toBe('# Second\n\nSecond slide body.');
    for (const slide of slides) {
      expect(slide.markdown).not.toContain('marp: true');
      expect(slide.markdown).not.toContain('theme: curio');
    }
  });

  it('keeps decks without frontmatter unchanged', () => {
    const slides = splitSlides('# One\n\n---\n\n# Two');
    expect(slides.map((slide) => slide.markdown)).toEqual(['# One', '# Two']);
  });

  it('only reads directives at the very start of the deck, never mid-document fences', () => {
    const slides = splitSlides('# Intro\n\ntext\n\n---\n\n# Two');
    expect(slides.map((slide) => slide.markdown)).toEqual(['# Intro\n\ntext', '# Two']);
  });
});

describe('withSlideNotes', () => {
  it('preserves the deck frontmatter when writing slide 1 notes', () => {
    const updated = withSlideNotes(MARP_DECK, 1, 'Say hello');
    expect(updated.startsWith('---\nmarp: true\ntheme: curio\npaginate: true\n---\n')).toBe(true);
    expect(updated).toContain('<!-- notes: Say hello -->');
    // The directives are not rewritten into a slide of their own.
    expect(updated.match(/^marp: true$/gm)).toHaveLength(1);
    const slides = splitSlides(updated);
    expect(slides).toHaveLength(2);
    expect(slides[0]?.notes).toBe('Say hello');
    expect(slides[0]?.markdown).toBe('# Opening\n\nFirst slide body.');
    expect(slides[1]?.markdown).toBe('# Second\n\nSecond slide body.');
  });

  it('does not prepend a blank line when writing notes on slide 1', () => {
    const updated = withSlideNotes('# Opening\n\n---\n\n# Second', 1, 'Hello');
    expect(updated.startsWith('# Opening')).toBe(true);
    expect(updated).toBe('# Opening\n\n<!-- notes: Hello -->\n\n---\n\n# Second');
  });

  it('still indents later slides after the separator', () => {
    const updated = withSlideNotes('# Opening\n\n---\n\n# Second', 2, 'Second notes');
    expect(updated.startsWith('# Opening')).toBe(true);
    expect(updated).toContain('\n---\n');
    expect(splitSlides(updated)[1]?.notes).toBe('Second notes');
    expect(splitSlides(updated)[0]?.markdown).toBe('# Opening');
  });

  it('removes notes when the new value is empty and leaves out-of-range indexes untouched', () => {
    const withNotes = withSlideNotes('# Only slide', 1, 'Read this');
    expect(withNotes).toBe('# Only slide\n\n<!-- notes: Read this -->\n');
    expect(withSlideNotes(withNotes, 1, '')).toBe('# Only slide\n');
    const deck = '# Only slide';
    expect(withSlideNotes(deck, 3, 'nowhere')).toBe(deck);
  });
});
