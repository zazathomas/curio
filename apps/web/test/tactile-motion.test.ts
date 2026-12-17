import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getHeroTransitionSlug, setHeroTransitionSlug } from '../src/lib/motion';

const stylesCss = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
const libraryCss = readFileSync(resolve(import.meta.dirname, '../src/pages/library.css'), 'utf8');

describe('Tactile Precision motion primitives & CSS contracts', () => {
  it('registers --fade-start and --fade-end with @property and gates scroll-driven rules with animation-range', () => {
    expect(stylesCss).toContain('@property --fade-start');
    expect(stylesCss).toContain('@property --fade-end');
    expect(libraryCss).toContain('@supports ((animation-timeline: scroll()) and (animation-range: 0% 100%))');
    expect(libraryCss).toContain('animation-timeline: scroll(block root)');
    expect(libraryCss).toContain('animation-timeline: scroll(self inline)');
  });

  it('keeps transition-behavior: allow-discrete separate from transition shorthands and defines top-level @starting-style', () => {
    expect(stylesCss).toContain('transition-behavior: allow-discrete;');
    expect(stylesCss).not.toMatch(/transition:\s*[^;]*allow-discrete/);
    expect(stylesCss).toContain('@starting-style');
    expect(stylesCss).toContain('.curio-spring-pop');
    expect(stylesCss).toContain('.curio-bulk-dock');
  });

  it('gates sibling-index() with a literal time value (never var()) and disables View Transitions under reduced motion', () => {
    expect(libraryCss).toContain('@supports (animation-delay: calc(sibling-index() * 0.1s))');
    expect(stylesCss).toContain(':root {\n  view-transition-name: none;\n}');
    expect(stylesCss).toContain('::view-transition {\n  pointer-events: none;\n}');
    expect(stylesCss).toContain('::view-transition-group(*)');
  });

  it('defines pointer-tracked hairline spotlight, drafting reticles, living hover thumbnails, star burst, and SVG check draw', () => {
    expect(libraryCss).toContain('--curio-mx');
    expect(libraryCss).toContain('mask-composite: exclude');
    expect(libraryCss).toContain('.thumb-bar-row i');
    expect(stylesCss).toContain('.curio-reticle--tl');
    expect(stylesCss).toContain('.curio-check-draw path');
    expect(stylesCss).toContain('.curio-star-burst');
    expect(stylesCss).toContain('.segmented-thumb');
    expect(stylesCss).toContain('.curio-scroll-shadows');
  });

  it('tracks hero transition slug cleanly without leaking stale state', () => {
    expect(getHeroTransitionSlug()).toBeNull();
    setHeroTransitionSlug('demo-slug');
    expect(getHeroTransitionSlug()).toBe('demo-slug');
    setHeroTransitionSlug(null);
    expect(getHeroTransitionSlug()).toBeNull();
  });
});
