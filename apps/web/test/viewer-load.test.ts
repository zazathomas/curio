import { describe, expect, it } from 'vitest';
import type { RenderDoc } from '../src/lib/api';
import {
  ViewerRequestGate,
  descriptorVersion,
  draftConflictsWithDescriptor,
  isSandboxViewer,
  renderDocMatches,
  shouldReuseRenderDoc,
  versionHasSource,
  viewerNeedsSource,
} from '../src/lib/viewerLoad';

function renderDoc(overrides: Partial<RenderDoc> = {}): RenderDoc {
  return {
    mode: 'srcdoc',
    slug: 'alpha',
    version: 3,
    title: 'Alpha',
    capabilities: ['storage'],
    byok_allowed: false,
    html: '<p>hello</p>',
    ...overrides,
  };
}

describe('viewer loading rules', () => {
  it('treats only HTML and React as source-free executable viewers', () => {
    expect(isSandboxViewer('text/html')).toBe(true);
    expect(isSandboxViewer('application/vnd.curio.react')).toBe(true);
    for (const type of [
      'text/markdown',
      'application/vnd.curio.slides',
      'application/vnd.excalidraw+json',
      'application/vnd.curio.board+json',
      'text/csv',
      'image/svg+xml',
      'application/json',
      'application/vnd.curio.code',
    ]) {
      expect(isSandboxViewer(type), type).toBe(false);
      expect(viewerNeedsSource(type), type).toBe(true);
    }
    expect(viewerNeedsSource(null)).toBe(false);
  });

  it('recognises a source-driven response even when the payload is empty', () => {
    expect(versionHasSource(null)).toBe(false);
    expect(versionHasSource({ content: null, files: null })).toBe(false);
    expect(versionHasSource({ content: '', files: null })).toBe(true);
    expect(versionHasSource({ content: null, files: {} })).toBe(true);
  });

  it('accepts a render document only for the exact artifact version it was requested for', () => {
    const doc = { slug: 'alpha', version: 3 };
    expect(renderDocMatches(doc, 'alpha', 3)).toBe(true);
    expect(renderDocMatches(doc, 'alpha', 2)).toBe(false);
    expect(renderDocMatches(doc, 'beta', 3)).toBe(false);
    expect(renderDocMatches(null, 'alpha', 3)).toBe(false);
    expect(renderDocMatches(doc, 'alpha', null)).toBe(false);
    expect(descriptorVersion({ version: { version: 3 } } as never)).toBe(3);
    expect(descriptorVersion({ version: null })).toBeNull();
  });

  it('preserves only a genuinely dirty draft when a descriptor reload lands', () => {
    const base = { active: true, draft: 'edited', currentSource: 'v1', descriptorSource: 'v2' };
    expect(draftConflictsWithDescriptor(base)).toBe(true);
    for (const draft of ['', '   ', 'local']) {
      expect(draftConflictsWithDescriptor({ ...base, draft, descriptorSource: null })).toBe(true);
      expect(draftConflictsWithDescriptor({ ...base, draft, descriptorSource: undefined })).toBe(true);
    }
    expect(draftConflictsWithDescriptor({ ...base, draft: '', descriptorSource: '' })).toBe(false);
    // A save/reload whose descriptor already equals the draft is lossless and may rehydrate.
    expect(draftConflictsWithDescriptor({ ...base, descriptorSource: 'edited' })).toBe(false);
    // An untouched pane simply follows the version it was showing.
    expect(draftConflictsWithDescriptor({ ...base, draft: 'v1' })).toBe(false);
    // Closed source surfaces never block a descriptor reload.
    expect(draftConflictsWithDescriptor({ ...base, active: false })).toBe(false);
  });

  it('reuses a render document only for the identical immutable view', () => {
    const srcdoc = renderDoc();
    expect(shouldReuseRenderDoc(srcdoc, { ...srcdoc, capabilities: ['storage'] })).toBe(true);
    expect(shouldReuseRenderDoc(srcdoc, { ...srcdoc, byok_allowed: undefined })).toBe(true);
    expect(shouldReuseRenderDoc(srcdoc, { ...srcdoc, html: '<p>changed</p>' })).toBe(false);
    for (const patch of [
      { slug: 'beta' },
      { version: 4 },
      { mode: 'origin' as const, src: 'https://render.example/r/alpha/v/3/tok' },
      { title: 'Renamed' },
      { byok_allowed: true },
      { capabilities: ['storage', 'downloads'] },
      { capabilities: [] },
    ]) {
      expect(shouldReuseRenderDoc(srcdoc, { ...srcdoc, ...patch }), JSON.stringify(patch)).toBe(false);
    }
    expect(shouldReuseRenderDoc(null, srcdoc)).toBe(false);
    expect(shouldReuseRenderDoc(srcdoc, null)).toBe(false);
  });

  it('ignores refreshed render tokens for the same origin-mode document', () => {
    const current = renderDoc({
      mode: 'origin',
      html: undefined,
      src: 'https://render.example/r/alpha/v/3/token-one',
    });
    const refreshed = { ...current, src: 'https://render.example/r/alpha/v/3/token-two' };
    expect(shouldReuseRenderDoc(current, refreshed)).toBe(true);
    // Query strings are tokens, not a different document; origin and pathname still bind it.
    expect(
      shouldReuseRenderDoc(
        { ...current, src: 'https://render.example/r/alpha/v/3/token?theme=dark' },
        current,
      ),
    ).toBe(true);
    expect(
      shouldReuseRenderDoc(current, { ...current, src: 'https://render.example/r/alpha/v/4/token-two' }),
    ).toBe(false);
    expect(
      shouldReuseRenderDoc(current, { ...current, src: 'https://other.example/r/alpha/v/3/token-two' }),
    ).toBe(false);
    expect(shouldReuseRenderDoc(current, { ...current, src: undefined })).toBe(false);
  });

  it('drops every response older than the newest navigation or version change', () => {
    const gate = new ViewerRequestGate();
    const first = gate.next();
    const second = gate.next();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    gate.invalidate();
    expect(gate.isCurrent(second)).toBe(false);
    // The next request after invalidation is current again; tokens never repeat.
    const third = gate.next();
    expect(gate.isCurrent(third)).toBe(true);
  });
});
