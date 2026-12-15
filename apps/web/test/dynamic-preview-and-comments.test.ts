import { describe, expect, it } from 'vitest';
import { extractArtifactPreview } from '@curio/shared';
import type { CommentView } from '../src/lib/api';
import { hasUnansweredCommentActivity } from '../src/pages/artifact/reader';

function makeComment(overrides: Partial<CommentView> = {}): CommentView {
  return {
    id: overrides.id ?? 'c1',
    parent_id: overrides.parent_id ?? null,
    version: overrides.version ?? 1,
    author_email: overrides.author_email ?? 'alex@example.com',
    author_via: overrides.author_via ?? 'web',
    body: overrides.body ?? 'Hello',
    created_at: overrides.created_at ?? 1_000,
    resolved_at: overrides.resolved_at ?? null,
    ...overrides,
  };
}

describe('extractArtifactPreview', () => {
  it('extracts markdown headings, callouts, and body lines without markdown syntax', () => {
    const preview = extractArtifactPreview(
      'text/markdown',
      'Notes',
      '# First week\n\n> [!NOTE]\n> 7 of 12 users wanted a sample.\n\n- **Bold** item with [link](https://example.com)\nSecond line.',
    );
    expect(preview).toEqual({
      kind: 'document',
      heading: 'First week',
      callout: '7 of 12 users wanted a sample.',
      lines: ['Bold item with link', 'Second line.'],
    });
  });

  it('extracts slide count, slide 1 heading, and first bullets', () => {
    const preview = extractArtifactPreview(
      'application/vnd.curio.slides',
      'Deck',
      '# Northstar\n\nSpring launch preview\n- 44% organic activation\n\n---\n\n## Slide 2\n\nMore',
    );
    expect(preview).toEqual({
      kind: 'slides',
      slideCount: 2,
      heading: 'Northstar',
      lines: ['Spring launch preview', '44% organic activation'],
    });
  });

  it('extracts bounded CSV headers and rows', () => {
    const preview = extractArtifactPreview(
      'text/csv',
      'Fieldwork',
      'Name,Channel,Minutes\nAda,Organic,4\nGrace,Paid,12',
    );
    expect(preview).toEqual({
      kind: 'csv',
      headers: ['Name', 'Channel', 'Minutes'],
      rows: [
        ['Ada', 'Organic', '4'],
        ['Grace', 'Paid', '12'],
      ],
      rowCount: 2,
    });
  });

  it('extracts Kanban board columns, counts, and top cards', () => {
    const preview = extractArtifactPreview(
      'application/vnd.curio.board+json',
      'Checklist',
      JSON.stringify({
        version: 1,
        columns: [
          { id: 'todo', title: 'Ready' },
          { id: 'done', title: 'Done' },
        ],
        cards: [
          { id: '1', column_id: 'todo', title: 'Draft notes' },
          { id: '2', column_id: 'todo', title: 'Verify metrics' },
          { id: '3', column_id: 'todo', title: 'Third hidden card' },
          { id: '4', column_id: 'done', title: 'Ship launch' },
        ],
      }),
    );
    expect(preview).toEqual({
      kind: 'board',
      columns: [
        { title: 'Ready', count: 3, cards: ['Draft notes', 'Verify metrics'] },
        { title: 'Done', count: 1, cards: ['Ship launch'] },
      ],
      totalCards: 4,
    });
  });

  it('normalizes Excalidraw shapes into a bounded coordinate box and skips deleted items', () => {
    const preview = extractArtifactPreview(
      'application/vnd.excalidraw+json',
      'Sketch',
      JSON.stringify({
        elements: [
          { type: 'rectangle', x: 100, y: 100, width: 120, height: 60, strokeColor: '#1e1e1e', backgroundColor: '#a5d8ff' },
          { type: 'text', x: 120, y: 120, width: 80, height: 20, text: 'Signup flow', strokeColor: '#1e1e1e' },
          { type: 'ellipse', x: 300, y: 100, width: 60, height: 60, isDeleted: true },
        ],
      }),
    );
    expect(preview?.kind).toBe('excalidraw');
    if (preview?.kind === 'excalidraw') {
      expect(preview.shapes).toHaveLength(2);
      const rect = preview.shapes[0]!;
      const label = preview.shapes[1]!;
      expect(rect.kind).toBe('rect');
      expect(label.kind).toBe('text');
      expect(label.text).toBe('Signup flow');
      // Text is centered at the box's geometric center so it never drifts off its container.
      expect(Math.abs(label.x - (rect.x + rect.w / 2))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(label.y - (rect.y + rect.h / 2))).toBeLessThanOrEqual(0.5);
    }
  });

  it('extracts inert heading and KPI metrics from HTML while stripping scripts', () => {
    const preview = extractArtifactPreview(
      'text/html',
      'Launch metrics',
      '<html><body><script>alert(1)</script><h1>Weekly activation</h1><small>Overall</small><b>36%</b><small>Signups</small><b>1,200</b></body></html>',
    );
    expect(preview).toEqual({
      kind: 'webapp',
      heading: 'Weekly activation',
      metrics: [
        { label: 'Overall', value: '36%' },
        { label: 'Signups', value: '1,200' },
      ],
      lines: [],
    });
  });

  it('strips click/href directives from Mermaid previews', () => {
    const preview = extractArtifactPreview(
      'application/vnd.curio.mermaid',
      'Map',
      'flowchart LR\n  A[Sign up] --> B[First value]\n  click A "javascript:alert(1)"',
    );
    expect(preview?.kind).toBe('mermaid');
    if (preview?.kind === 'mermaid') {
      expect(preview.source).not.toContain('click');
      expect(preview.nodes).toEqual(['Sign up', 'First value']);
    }
  });
});

describe('hasUnansweredCommentActivity', () => {
  it('returns true when someone replies to the user and clears once the user replies back', () => {
    const root = makeComment({ id: 'r1', author_email: 'alex@example.com', created_at: 100 });
    const reply = makeComment({
      id: 'r2',
      parent_id: 'r1',
      author_email: 'mina@example.com',
      body: 'Looks great, one tweak?',
      created_at: 200,
    });
    expect(hasUnansweredCommentActivity([root, reply], 'alex@example.com')).toBe(true);

    const followUp = makeComment({
      id: 'r3',
      parent_id: 'r1',
      author_email: 'alex@example.com',
      body: 'Updated!',
      created_at: 300,
    });
    expect(hasUnansweredCommentActivity([root, reply, followUp], 'alex@example.com')).toBe(false);
  });

  it('returns true on @mentions (structured or body) and clears when the thread is resolved', () => {
    const mention = makeComment({
      id: 'm1',
      author_email: 'mina@example.com',
      body: 'Hey @alex can you check this?',
      created_at: 200,
    });
    expect(hasUnansweredCommentActivity([mention], 'alex@example.com')).toBe(true);
    expect(hasUnansweredCommentActivity([{ ...mention, resolved_at: 250 }], 'alex@example.com')).toBe(false);
    expect(hasUnansweredCommentActivity([mention], 'other@example.com')).toBe(false);
  });
});
