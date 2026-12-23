/**
 * Regression suite for Lane 2 fixes:
 *  - P1-1: application/json publish-time JSON.parse validation (400 json_invalid)
 *  - P2-5: text/csv balanced quotes (400 csv_invalid), image/svg+xml well-formedness (400 svg_invalid),
 *          and application/vnd.curio.mermaid header validation (400 mermaid_invalid)
 *  - P2-6: application/vnd.curio.code language check against highlight.js languages/aliases (non-fatal note)
 *  - P1-6: deduplicate no-op writes across all artifact types in update() and restore()
 *  - P1-2 & P1-3: anchor kind-vs-type matching (400 anchor_type_mismatch) & logical bounds (400 anchor_out_of_range)
 *  - P1-7: surface pending_invites in SharingService.view() & cancel via SharingService.revoke()
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest } from './support.js';
import type { Actor } from '../src/context.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function actorFor(userId: string, email: string): Actor {
  return {
    kind: 'human',
    userId,
    email,
    user: {
      id: userId,
      email,
      displayName: null,
      createdAt: Date.now(),
      lastSeenAt: null,
      isOperator: false,
      commentNotifications: false,
      deactivatedAt: null,
    },
    via: 'web',
    clientName: 'web',
    clientSessionId: null,
    sessionId: null,
    tokenId: null,
    tokenName: null,
    scopes: [],
    artifactScope: null,
    ip: '127.0.0.1',
    userAgent: 'vitest',
  };
}

describe('P1-1 & P2-5: publish-time payload validation (json, csv, svg, mermaid)', () => {
  it('rejects malformed application/json on create and update with 400 json_invalid', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'json-val@example.com');

    const badCreate = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Bad JSON', type: 'application/json', content: '{not json' },
    });
    expect(badCreate.status).toBe(400);
    expect(badCreate.body).toMatchObject({ error: 'json_invalid', type: 'application/json' });

    const okCreate = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Good JSON', type: 'application/json', content: '{"ok":true}' },
    });
    expect(okCreate.status).toBe(201);
    const slug = String((okCreate.body as { slug: string }).slug);

    const badUpdate = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '[1, 2,' },
    });
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.body).toMatchObject({ error: 'json_invalid', type: 'application/json' });
  });

  it('rejects unbalanced quotes in text/csv with 400 csv_invalid while allowing escaped quotes', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'csv-val@example.com');

    const badCsv = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Bad CSV', type: 'text/csv', content: 'a,b,c\n"unterminated,2,3\n' },
    });
    expect(badCsv.status).toBe(400);
    expect(badCsv.body).toMatchObject({ error: 'csv_invalid', type: 'text/csv' });

    const okCsv = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Good CSV', type: 'text/csv', content: 'a,b\n"hello ""world""",2\n' },
    });
    expect(okCsv.status).toBe(201);
  });

  it('rejects unclosed/mismatched SVG tags with 400 svg_invalid while allowing self-closing tags', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'svg-val@example.com');

    for (const badSvg of [
      '<svg><rect></svg',
      '<svg><rect></svg>',
      '<svg></rect></svg>',
      '<svg><circle r="4">',
      '<div>not an svg</div>',
    ]) {
      const res = await webRequest(harness, owner, '/api/v1/artifacts', {
        method: 'POST',
        body: { title: 'Bad SVG', type: 'image/svg+xml', content: badSvg },
      });
      expect(res.status, badSvg).toBe(400);
      expect(res.body, badSvg).toMatchObject({ error: 'svg_invalid', type: 'image/svg+xml' });
    }

    const validSelfClosing = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Valid SVG',
        type: 'image/svg+xml',
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="10" height="10"/><path d="M0 0 L5 5"/><circle r="2"/></g></svg>',
      },
    });
    expect(validSelfClosing.status).toBe(201);

    const sanitizedValid = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Sanitized Valid SVG',
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="4" height="4"/></svg>',
      },
    });
    expect(sanitizedValid.status).toBe(201);
    expect((sanitizedValid.body as { sanitized: boolean }).sanitized).toBe(true);
  });

  it('validates Mermaid diagram headers while skipping comments, frontmatter, and directives', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'mermaid-val@example.com');

    for (const badMermaid of [
      'this is not valid mermaid syntax @#$%^&*()',
      '%% just a comment\n%% another comment',
      '---\ntitle: Unclosed frontmatter\nflowchart LR\n  A --> B',
      '%%{init: {"theme": "dark"}\nflowchart LR\n  A --> B',
    ]) {
      const res = await webRequest(harness, owner, '/api/v1/artifacts', {
        method: 'POST',
        body: { title: 'Bad Mermaid', type: 'application/vnd.curio.mermaid', content: badMermaid },
      });
      expect(res.status, badMermaid).toBe(400);
      expect(res.body, badMermaid).toMatchObject({ error: 'mermaid_invalid', type: 'application/vnd.curio.mermaid' });
    }

    for (const okMermaid of [
      'flowchart LR\n  A --> B',
      '%% leading comment\nsequenceDiagram\n  Alice->>Bob: Hi',
      '---\ntitle: Auth Flow\n---\n%%{init: {"theme": "neutral"}}%%\n%% note\ngraph TD\n  A-->B',
      'erDiagram\n  USER ||--o{ ORDER : places',
      'pie showData\n  "A" : 40\n  "B" : 60',
    ]) {
      const res = await webRequest(harness, owner, '/api/v1/artifacts', {
        method: 'POST',
        body: { title: 'Good Mermaid', type: 'application/vnd.curio.mermaid', content: okMermaid },
      });
      expect(res.status, okMermaid).toBe(201);
    }
  });
});

describe('P2-6: code artifact language check', () => {
  it('accepts unknown code languages with a non-fatal note and omits note for known highlight.js languages/aliases', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'code-lang@example.com');
    const actor = actorFor(owner.userId, owner.email);

    const unknown = await harness.curio.deps.artifacts.create(actor, {
      title: 'Mystery Code',
      type: 'application/vnd.curio.code',
      language: 'brainfuck-nonexistent-xyz' as never,
      content: '+++++',
    });
    expect(unknown.version).toBe(1);
    expect(unknown.note).toContain('Unknown code language "brainfuck-nonexistent-xyz"');

    const updatedUnknown = await harness.curio.deps.artifacts.update(actor, unknown.slug, {
      content: '++++++',
      parent_version: 1,
    });
    expect(updatedUnknown.version).toBe(2);
    expect(updatedUnknown.note).toContain('Unknown code language "brainfuck-nonexistent-xyz"');

    const known = await harness.curio.deps.artifacts.create(actor, {
      title: 'TS Alias',
      type: 'application/vnd.curio.code',
      language: 'ts' as never,
      content: 'const x: number = 1;',
    });
    expect(known.version).toBe(1);
    expect(known.note).toBeUndefined();
  });
});

describe('P1-6: deduplicate no-op writes across all artifact types in update() and restore()', () => {
  it('short-circuits identical update() across markdown and bundles even at an explicit 5-version cap', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'noop-update@example.com');

    // Markdown artifact pushed all the way to an explicit 5-version cap, then placed under
    // legal hold so the cap is enforced strictly instead of rolling old versions forward.
    const md = await createArtifact(harness, owner, { type: 'text/markdown', content: '# v1\n', max_versions: 5 });
    for (let v = 1; v < 5; v += 1) {
      const bump = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
        method: 'PUT',
        body: { parent_version: v, content: `# v${v + 1}\n` },
      });
      expect(bump.status).toBe(200);
    }
    expect(await harness.repo.countVersions(md.id)).toBe(5);
    const holdRes = await webRequest(harness, ops, `/api/v1/admin/artifacts/${md.slug}/legal-hold`, {
      method: 'POST',
      body: { held: true },
    });
    expect(holdRes.status, JSON.stringify(holdRes.body)).toBe(200);

    // Identical content + metadata at cap 5 must NOT fail with version_limit_reached or mint v6.
    const noopMd = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 5, content: '# v5\n' },
    });
    expect(noopMd.status, JSON.stringify(noopMd.body)).toBe(200);
    expect(noopMd.body).toMatchObject({ version: 5, no_op: true });
    expect(await harness.repo.countVersions(md.id)).toBe(5);

    // Changing only title IS a real change and hits the cap when at 5 under legal hold.
    const titleChange = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 5, title: 'Renamed at cap' },
    });
    expect(titleChange.status).toBe(422);
    expect(titleChange.body).toMatchObject({ error: 'version_limit_reached' });

    // Bundle artifact no-op update also short-circuits.
    const bundle = await createArtifact(harness, owner, {
      type: 'text/html',
      content: '',
      files: { 'index.html': '<h1>Hi</h1>', 'app.js': 'console.log(1);' },
    });
    const noopBundle = await webRequest(harness, owner, `/api/v1/artifacts/${bundle.slug}`, {
      method: 'PUT',
      body: {
        parent_version: 1,
        files: { 'app.js': 'console.log(1);', 'index.html': '<h1>Hi</h1>' },
      },
    });
    expect(noopBundle.status).toBe(200);
    expect(noopBundle.body).toMatchObject({ version: 1, no_op: true });
    expect(await harness.repo.countVersions(bundle.id)).toBe(1);
  });

  it('short-circuits restore() to currentVersion or identical historical version without minting a version', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'noop-restore@example.com');
    const md = await createArtifact(harness, owner, { type: 'text/markdown', content: '# same\n', max_versions: 5 });

    // v2 changes content; v3 matches v1 content again; v4 & v5 reach the explicit 5-version cap.
    await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '# different\n' },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 2, content: '# same\n' },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 3, content: '# v4\n' },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}`, {
      method: 'PUT',
      body: { parent_version: 4, content: '# same\n' },
    });
    expect(await harness.repo.countVersions(md.id)).toBe(5);

    // Restoring currentVersion (v5) at cap 5 is a no-op.
    const restoreCurrent = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/restore`, {
      method: 'POST',
      body: { version: 5 },
    });
    expect(restoreCurrent.status, JSON.stringify(restoreCurrent.body)).toBe(200);
    expect(restoreCurrent.body).toMatchObject({ version: 5, no_op: true });
    expect(await harness.repo.countVersions(md.id)).toBe(5);

    // Restoring v1 (whose contentSha256 and metadata equal current v5) is also a no-op.
    const restoreIdentical = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/restore`, {
      method: 'POST',
      body: { version: 1 },
    });
    expect(restoreIdentical.status, JSON.stringify(restoreIdentical.body)).toBe(200);
    expect(restoreIdentical.body).toMatchObject({ version: 5, no_op: true });
    expect(await harness.repo.countVersions(md.id)).toBe(5);
  });
});

describe('P1-2 & P1-3: anchor kind-vs-type matching & logical bounds validation', () => {
  it('rejects mismatched anchor kinds with 400 anchor_type_mismatch', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'anchor-mismatch@example.com');

    const csv = await createArtifact(harness, owner, { type: 'text/csv', content: 'a,b\n1,2\n' });
    const badBoardOnCsv = await webRequest(harness, owner, `/api/v1/artifacts/${csv.slug}/comments`, {
      method: 'POST',
      body: { body: 'wrong anchor', anchor: { kind: 'board_card', cardId: 'c1' } },
    });
    expect(badBoardOnCsv.status).toBe(400);
    expect(badBoardOnCsv.body).toMatchObject({
      error: 'anchor_type_mismatch',
      artifact_type: 'text/csv',
      anchor_kind: 'board_card',
      allowed_kinds: ['csv_cell', 'region'],
    });

    const md = await createArtifact(harness, owner, { type: 'text/markdown', content: '# Hello\n' });
    const badSlideOnMd = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/comments`, {
      method: 'POST',
      body: { body: 'wrong anchor', anchor: { kind: 'slide', index: 1 } },
    });
    expect(badSlideOnMd.status).toBe(400);
    expect(badSlideOnMd.body).toMatchObject({
      error: 'anchor_type_mismatch',
      artifact_type: 'text/markdown',
      anchor_kind: 'slide',
      allowed_kinds: ['markdown_range', 'region'],
    });
  });

  it('rejects out-of-bounds anchors with 400 anchor_out_of_range and accepts valid ones', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'anchor-bounds@example.com');

    // 1. markdown_range bounds
    const md = await createArtifact(harness, owner, { type: 'text/markdown', content: 'line 1\nline 2\nline 3' });
    for (const anchor of [
      { kind: 'markdown_range', start: 3, end: 1 },
      { kind: 'markdown_range', start: 0, end: 2 },
      { kind: 'markdown_range', start: 1, end: 10 },
      { kind: 'markdown_range', start: 5, end: 6 },
    ]) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/comments`, {
        method: 'POST',
        body: { body: 'oob', anchor },
      });
      expect(res.status, JSON.stringify(anchor)).toBe(400);
      expect(res.body).toMatchObject({ error: 'anchor_out_of_range' });
    }
    const okMd = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/comments`, {
      method: 'POST',
      body: { body: 'ok', anchor: { kind: 'markdown_range', start: 1, end: 3 } },
    });
    expect(okMd.status).toBe(201);

    // 2. code_line bounds (single-file & bundle)
    const bundle = await createArtifact(harness, owner, {
      type: 'text/html',
      content: '',
      files: { 'index.html': '<p>1</p>\n<p>2</p>', 'app.js': 'const a = 1;\nconst b = 2;' },
    });
    for (const anchor of [
      { kind: 'code_line', startLine: 1, endLine: 1 }, // missing file
      { kind: 'code_line', file: 'missing.html', startLine: 1, endLine: 1 }, // nonexistent file
      { kind: 'code_line', file: 'app.js', startLine: 2, endLine: 1 }, // inverted
      { kind: 'code_line', file: 'app.js', startLine: 1, endLine: 5 }, // exceeds line count
    ]) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${bundle.slug}/comments`, {
        method: 'POST',
        body: { body: 'oob', anchor },
      });
      expect(res.status, JSON.stringify(anchor)).toBe(400);
      expect(res.body).toMatchObject({ error: 'anchor_out_of_range' });
    }
    const okBundle = await webRequest(harness, owner, `/api/v1/artifacts/${bundle.slug}/comments`, {
      method: 'POST',
      body: { body: 'ok', anchor: { kind: 'code_line', file: 'app.js', startLine: 1, endLine: 2 } },
    });
    expect(okBundle.status).toBe(201);

    // 3. slide bounds (1-based: 1..slideCount)
    const slides = await createArtifact(harness, owner, {
      type: 'application/vnd.curio.slides',
      content: '# Slide 1\n---\n# Slide 2',
    });
    const oobSlide = await webRequest(harness, owner, `/api/v1/artifacts/${slides.slug}/comments`, {
      method: 'POST',
      body: { body: 'oob', anchor: { kind: 'slide', index: 3 } },
    });
    expect(oobSlide.status).toBe(400);
    expect(oobSlide.body).toMatchObject({ error: 'anchor_out_of_range', slide_count: 2 });

    const okSlide = await webRequest(harness, owner, `/api/v1/artifacts/${slides.slug}/comments`, {
      method: 'POST',
      body: { body: 'ok', anchor: { kind: 'slide', index: 2 } },
    });
    expect(okSlide.status).toBe(201);

    // 4. board_card bounds
    const board = await createArtifact(harness, owner, {
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify({
        version: 1,
        columns: [{ id: 'todo', title: 'To Do' }],
        cards: [{ id: 'card-1', column_id: 'todo', title: 'First task' }],
      }),
    });
    const oobCard = await webRequest(harness, owner, `/api/v1/artifacts/${board.slug}/comments`, {
      method: 'POST',
      body: { body: 'oob', anchor: { kind: 'board_card', cardId: 'nonexistent-card' } },
    });
    expect(oobCard.status).toBe(400);
    expect(oobCard.body).toMatchObject({ error: 'anchor_out_of_range', card_id: 'nonexistent-card' });

    const okCard = await webRequest(harness, owner, `/api/v1/artifacts/${board.slug}/comments`, {
      method: 'POST',
      body: { body: 'ok', anchor: { kind: 'board_card', cardId: 'card-1' } },
    });
    expect(okCard.status).toBe(201);

    // 5. region anchor bounds (accepted across every rendered artifact type, rejects out-of-range boxes)
    for (const anchor of [
      { kind: 'region', x: 0.7, y: 0.2, width: 0.5, height: 0.2 }, // x + width > 1
      { kind: 'region', x: 0.1, y: 0.8, width: 0.2, height: 0.4 }, // y + height > 1
      {
        kind: 'region',
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.2,
        target: { selector: '#chart', offsetX: 0.7, offsetY: 0.1, offsetW: 0.5, offsetH: 0.2 },
      }, // target offsetX + offsetW > 1
    ]) {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${md.slug}/comments`, {
        method: 'POST',
        body: { body: 'oob region', anchor },
      });
      expect(res.status, JSON.stringify(anchor)).toBe(400);
      expect(res.body).toMatchObject({ error: 'anchor_out_of_range' });
    }
    const oobSlideRegion = await webRequest(harness, owner, `/api/v1/artifacts/${slides.slug}/comments`, {
      method: 'POST',
      body: { body: 'oob slide region', anchor: { kind: 'region', x: 0.1, y: 0.1, width: 0.3, height: 0.3, slideIndex: 9 } },
    });
    expect(oobSlideRegion.status).toBe(400);
    expect(oobSlideRegion.body).toMatchObject({ error: 'anchor_out_of_range', slide_count: 2 });

    const okSlideRegion = await webRequest(harness, owner, `/api/v1/artifacts/${slides.slug}/comments`, {
      method: 'POST',
      body: {
        body: 'Check this chart',
        anchor: {
          kind: 'region',
          x: 0.15,
          y: 0.2,
          width: 0.4,
          height: 0.35,
          slideIndex: 2,
          label: 'Image: Revenue chart',
          excerpt: 'Q4 growth',
        },
      },
    });
    expect(okSlideRegion.status).toBe(201);
    expect((okSlideRegion.body as { comment: { anchor_kind: string; anchor: Record<string, unknown> } }).comment).toMatchObject({
      anchor_kind: 'region',
      anchor: { kind: 'region', x: 0.15, y: 0.2, width: 0.4, height: 0.35, slideIndex: 2, label: 'Image: Revenue chart' },
    });

    const okHtmlRegion = await webRequest(harness, owner, `/api/v1/artifacts/${bundle.slug}/comments`, {
      method: 'POST',
      body: {
        body: 'Adjust button contrast',
        anchor: {
          kind: 'region',
          x: 0.1,
          y: 0.25,
          width: 0.3,
          height: 0.12,
          target: { selector: '#cta', tag: 'button', offsetX: 0, offsetY: 0, offsetW: 1, offsetH: 1 },
          label: 'Submit button',
        },
      },
    });
    expect(okHtmlRegion.status).toBe(201);
  });
});

describe('P1-7: surface and cancel pending share invites', () => {
  it('lists pending share invites in sharing view and cancels them via revoke()', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'pending-share@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Shared\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    // Queue a pending share invite via agent.
    const queued = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['nobody@example.com'], role: 'viewer' },
    });
    expect(queued.status).toBe(200);
    const pendingId = (queued.body as { pending: { id: string; code: string } }).pending.id;
    const pendingCode = (queued.body as { pending: { id: string; code: string } }).pending.code;

    // Sharing view surfaces pending_invites.
    const sharingBefore = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/sharing`);
    expect(sharingBefore.status).toBe(200);
    const invitesBefore = (sharingBefore.body as { pending_invites: Record<string, unknown>[] }).pending_invites;
    expect(invitesBefore).toHaveLength(1);
    expect(invitesBefore[0]).toMatchObject({
      id: pendingId,
      emails: ['nobody@example.com'],
      groups: [],
      role: 'viewer',
      code: pendingCode,
    });

    // Revoking the pending email cancels the invite instead of returning not_found.
    const revoked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['nobody@example.com'] },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({
      results: [{ email: 'nobody@example.com', status: 'cancelled_pending', principal_kind: 'email' }],
    });

    // Pending invite disappears from sharing view, and the confirmation can no longer be approved.
    const sharingAfter = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/sharing`);
    expect((sharingAfter.body as { pending_invites: unknown[] }).pending_invites).toHaveLength(0);

    const approveCancelled = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      body: {},
    });
    expect(approveCancelled.status).toBe(400);
  });

  it('supports partial cancellation of multi-target pending invites and group pending invites', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'pending-multi@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Team\n' });
    await harness.repo.insertGroup({
      id: crypto.randomUUID(),
      name: 'eng-team',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const queued = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['alice@example.com', 'bob@example.com'], groups: ['eng-team'], role: 'editor' },
    });
    expect(queued.status).toBe(200);
    const pendingId = (queued.body as { pending: { id: string } }).pending.id;

    // Cancel only alice and eng-team; bob remains pending.
    const partial = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['alice@example.com'], groups: ['eng-team'] },
    });
    expect(partial.status).toBe(200);
    expect(partial.body).toEqual({
      results: [
        { email: 'eng-team', status: 'cancelled_pending', principal_kind: 'group' },
        { email: 'alice@example.com', status: 'cancelled_pending', principal_kind: 'email' },
      ],
    });

    const sharingMid = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/sharing`);
    const invitesMid = (sharingMid.body as { pending_invites: { emails: string[]; groups: string[] }[] }).pending_invites;
    expect(invitesMid).toHaveLength(1);
    expect(invitesMid[0]?.emails).toEqual(['bob@example.com']);
    expect(invitesMid[0]?.groups).toEqual([]);

    // Approving now only invites bob@example.com.
    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      body: {},
    });
    expect(approved.status).toBe(200);
    expect(await harness.repo.findGrant(artifact.id, 'bob@example.com')).toBeTruthy();
    expect(await harness.repo.findGrant(artifact.id, 'alice@example.com')).toBeUndefined();
  });
});
