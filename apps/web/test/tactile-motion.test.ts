import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getHeroTransitionSlug, setHeroTransitionSlug } from '../src/lib/motion';

const stylesCss = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
const gallery = readFileSync(resolve(import.meta.dirname, '../src/pages/GalleryPage.tsx'), 'utf8');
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

  it('never delays gallery cards behind an entrance animation and disables View Transitions under reduced motion', () => {
    expect(libraryCss).not.toMatch(/\.curio-gallery-grid > \.filecard \{[^}]*animation/);
    expect(libraryCss).toMatch(/\.library-results\[data-first-view\] \{\s*animation: none;/);
    expect(stylesCss).toContain(':root {\n  view-transition-name: none;\n}');
    expect(stylesCss).toContain('::view-transition {\n  pointer-events: none;\n}');
    expect(stylesCss).toContain('::view-transition-group(*)');
  });

  it('keeps only the lift and the pointer-following border when hovering a gallery card', () => {
    expect(stylesCss).toMatch(/\.curio-lift:hover \{[^}]*transform: translateY\(-2px\)/);
    expect(libraryCss).toContain('240px circle at var(--curio-mx) var(--curio-my)');
    expect(gallery).toContain('onPointerMove={updateSpotlightCoords}');
    expect(libraryCss).not.toContain('sheen');
    expect(libraryCss).not.toMatch(/\.filecard:hover[^{]*(?:::before|\.thumb-)/);
    expect(stylesCss).not.toMatch(/\.filecard[^{]*\.curio-reticle/);
    expect(gallery).not.toContain('DraftingReticles');
  });

  it('defines copy-link reticles, star burst, and SVG check draw', () => {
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
