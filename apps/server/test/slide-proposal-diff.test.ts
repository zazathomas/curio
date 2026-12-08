/**
 * Slide comparison payload for a staged proposal on a slide deck (`GET .../proposals/:id/slide-diff`).
 *
 * The read hands the client the proposal's two exact decks — the immutable base version and the
 * staged payload — split into bounded slides. It never substitutes the artifact's live content
 * (a vanished base version is reported, not replaced), it is limited to callers who may already
 * read the proposal's diff, and every payload is bounded so a long deck or a huge slide cannot
 * turn a review into an unbounded response.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const DECK = '# One\n\nFirst slide.\n\n---\n\n# Two\n\nSecond slide body.\n\n---\n\n# Three\n\nThird.\n';
/** Slide 2 edited, a slide inserted after it, slide 3 dropped. */
const PROPOSED =
  '# One\n\nFirst slide.\n\n---\n\n# Two\n\nSecond slide, tightened.\n\n---\n\n# New\n\nInserted slide.\n';

interface SlidePayload {
  index: number;
  markdown: string;
  notes: string | null;
  key: string;
  truncated: boolean;
  notes_truncated: boolean;
}

interface SlideDiffBody {
  status: 'ok' | 'unavailable';
  reason?: string;
  message?: string;
  from?: { version: number; content_sha256: string } | null;
  to?: { version: number; content_sha256: string };
  base?: { count: number; truncated: boolean; slides: SlidePayload[] };
  staged?: { count: number; truncated: boolean; slides: SlidePayload[] };
  [key: string]: unknown;
}

async function slideDiff(
  h: Harness,
  session: Session | null,
  slug: string,
  proposalId: string,
): Promise<{ status: number; body: SlideDiffBody }> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/proposals/${proposalId}/slide-diff`, {
    ...(session ? { headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl } } : {}),
  });
  return { status: res.status, body: res.body as SlideDiffBody };
}

async function stage(
  h: Harness,
  session: Session,
  slug: string,
  content: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    body: { title: 'Deck change', content, ...extra },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { proposal: { id: string } }).proposal.id;
}

describe('slide proposal diff', () => {
  it('returns the exact base and staged decks of an authorized slides proposal', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-owner@example.com');
    const deck = await createArtifact(harness, owner, { title: 'Deck', type: 'application/vnd.curio.slides', content: DECK });
    const proposalId = await stage(harness, owner, deck.slug, PROPOSED);

    const { status, body } = await slideDiff(harness, owner, deck.slug, proposalId);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.status).toBe('ok');

    const base = await harness.repo.findVersion(deck.id, 1);
    const proposal = await harness.repo.findProposal(proposalId);
    // Both sides name the exact immutable payloads they carry: the base version's hash and the staged hash.
    expect(body.from).toEqual({ version: 1, content_sha256: base!.contentSha256 });
    expect(body.to).toEqual({ version: 1, content_sha256: proposal!.contentSha256 });

    expect(body.base?.count).toBe(3);
    expect(body.base?.slides.map((slide) => slide.index)).toEqual([1, 2, 3]);
    expect(body.base?.slides[1]?.markdown).toContain('Second slide body.');
    expect(body.base?.slides[0]?.notes).toBeNull();
    expect(body.base?.slides.every((slide) => slide.truncated === false && slide.notes_truncated === false)).toBe(true);

    expect(body.staged?.count).toBe(3);
    expect(body.staged?.slides.map((slide) => slide.index)).toEqual([1, 2, 3]);
    expect(body.staged?.slides[1]?.markdown).toContain('Second slide, tightened.');
    expect(body.staged?.slides[2]?.markdown).toContain('Inserted slide.');
    // Slide 2 differs in content, so its equality keys differ; slide 1 is identical on both sides.
    expect(body.base?.slides[1]?.key).not.toBe(body.staged?.slides[1]?.key);
    expect(body.base?.slides[0]?.key).toBe(body.staged?.slides[0]?.key);
    expect(body.base?.slides[0]?.key).toMatch(/^[0-9a-f]{64}$/);

    // The artifact moves on to v2 while the proposal still sits on v1: the comparison keeps
    // naming v1's slides, never the live content.
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${deck.slug}`, {
      method: 'PUT',
      body: { content: `# One\n\nFirst slide, REWRITTEN IN V2.\n\n---\n\n# Two\n\nSecond slide body.\n`, parent_version: 1 },
    });
    expect(published.status).toBe(200);
    const again = await slideDiff(harness, owner, deck.slug, proposalId);
    expect(again.body.from?.version).toBe(1);
    expect(again.body.base?.slides[0]?.markdown).toContain('First slide.');
    expect(again.body.base?.slides[0]?.markdown).not.toContain('REWRITTEN IN V2');
    expect(again.body.base?.slides[0]?.key).toBe(body.base?.slides[0]?.key);

    // The diff read stays the source of truth for the unified text, and names the artifact type
    // so the client knows a slide comparison applies.
    const diff = await webRequest(harness, owner, `/api/v1/artifacts/${deck.slug}/proposals/${proposalId}/diff`);
    expect(diff.status).toBe(200);
    expect((diff.body as { artifact_type: string }).artifact_type).toBe('application/vnd.curio.slides');
  });

  it('is limited to the author and contributors, never other artifacts\u2019 proposals, and readable by read-only agents', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-auth-owner@example.com');
    const deck = await createArtifact(harness, owner, { title: 'Deck', type: 'application/vnd.curio.slides', content: DECK });
    const proposalId = await stage(harness, owner, deck.slug, PROPOSED);
    const other = await createArtifact(harness, owner, { title: 'Other', type: 'application/vnd.curio.slides', content: DECK });

    // Anonymous: no history access.
    const anonymous = await slideDiff(harness, null, deck.slug, proposalId);
    expect(anonymous.status).toBe(403);

    // A viewer can read the artifact but not a proposal body: uniform refusal.
    await grant(harness, deck.id, 'slide-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'slide-viewer@example.com');
    const refused = await slideDiff(harness, viewer, deck.slug, proposalId);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain('tightened');

    // A contributor may compare any proposal on the artifact…
    await grant(harness, deck.id, 'slide-contrib@example.com', 'contributor');
    const contributor = await signIn(harness, 'slide-contrib@example.com');
    const allowed = await slideDiff(harness, contributor, deck.slug, proposalId);
    expect(allowed.status).toBe(200);
    expect(allowed.body.status).toBe('ok');

    // …but a proposal id that belongs to another artifact is simply not found (the owner can read
    // both artifacts, so this is the id mismatch alone), and a contributor with no access to the
    // other artifact gets the same uniform refusal as any unauthorized request.
    const foreign = await stage(harness, owner, other.slug, DECK);
    const mismatch = await slideDiff(harness, owner, other.slug, proposalId);
    expect(mismatch.status).toBe(404);
    expect(JSON.stringify(mismatch.body)).not.toContain('tightened');
    const crossRead = await slideDiff(harness, contributor, other.slug, proposalId);
    expect(crossRead.status).toBe(403);
    expect(JSON.stringify(crossRead.body)).not.toContain('tightened');
    // The other artifact's own proposal reads normally, and carries only its own deck.
    const own = await slideDiff(harness, owner, other.slug, foreign);
    expect(own.status).toBe(200);
    expect(own.body.staged?.slides[1]?.markdown).toContain('Second slide body.');
    expect(JSON.stringify(own.body)).not.toContain('tightened');

    // REST parity: a read-only agent token reaches the same payload; a viewer-role agent does not.
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const asAgent = await agentRequest(harness, readOnly, `/api/v1/artifacts/${deck.slug}/proposals/${proposalId}/slide-diff`);
    expect(asAgent.status).toBe(200);
    expect((asAgent.body as SlideDiffBody).status).toBe('ok');
    const viewerToken = await mintToken(harness, viewer.userId, ['curio:read']);
    const viewerAgent = await agentRequest(harness, viewerToken, `/api/v1/artifacts/${deck.slug}/proposals/${proposalId}/slide-diff`);
    expect(viewerAgent.status).toBe(403);
  });

  it('reports a vanished base version instead of substituting the live deck', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-gone-owner@example.com');
    const deck = await createArtifact(harness, owner, { title: 'Deck', type: 'application/vnd.curio.slides', content: DECK });
    const proposalId = await stage(harness, owner, deck.slug, PROPOSED);

    // The live deck changes first, then the base version disappears (as a retention prune would).
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${deck.slug}`, {
      method: 'PUT',
      body: { content: `# Live\n\nLive content.\n`, parent_version: 1 },
    });
    expect(published.status).toBe(200);
    expect(await harness.repo.deleteVersion(deck.id, 1)).toBe(true);

    const { status, body } = await slideDiff(harness, owner, deck.slug, proposalId);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.status).toBe('unavailable');
    expect(body.reason).toBe('base_missing');
    expect(body.from).toBeNull();
    expect(body.to).toEqual({ version: 1, content_sha256: (await harness.repo.findProposal(proposalId))!.contentSha256 });
    expect(body.base).toBeUndefined();
    expect(body.staged).toBeUndefined();
    expect(body.message).toContain('Version 1');
    // Neither the live v2 deck nor the staged slides are handed over in place of the base.
    expect(JSON.stringify(body)).not.toContain('Live content');
    expect(JSON.stringify(body)).not.toContain('tightened');
  });

  it('answers not_slides for payloads without slides', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-kind-owner@example.com');
    const doc = await createArtifact(harness, owner, { title: 'Doc', type: 'text/markdown', content: '# v1\n' });
    const docProposal = await stage(harness, owner, doc.slug, '# v2\n');
    const notSlides = await slideDiff(harness, owner, doc.slug, docProposal);
    expect(notSlides.status).toBe(200);
    expect(notSlides.body).toMatchObject({ status: 'unavailable', reason: 'not_slides', from: { version: 1 } });

    // A file bundle is not a deck either: the type check answers before any payload is split.
    const bundle = await createArtifact(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      content: '',
      files: { 'index.html': '<p>one</p>' },
    });
    const bundleProposal = await stage(harness, owner, bundle.slug, '', { files: { 'index.html': '<p>two</p>' } });
    const asBundle = await slideDiff(harness, owner, bundle.slug, bundleProposal);
    expect(asBundle.status).toBe(200);
    expect(asBundle.body).toMatchObject({ status: 'unavailable', reason: 'not_slides' });
    expect(JSON.stringify(asBundle.body)).not.toContain('<p>');
  });

  it('bounds long decks and oversized slides while keeping slide equality exact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-bounds-owner@example.com');
    const longDeck = Array.from({ length: 205 }, (_, i) => `# Slide ${i + 1}\n\nBody ${i + 1}.\n`).join('\n---\n');
    const longArtifact = await createArtifact(harness, owner, {
      title: 'Long deck',
      type: 'application/vnd.curio.slides',
      content: longDeck,
    });
    const grown = `${longDeck}\n---\n\n# Extra\n\nAt the end.\n`;
    const longProposal = await stage(harness, owner, longArtifact.slug, grown);
    const long = await slideDiff(harness, owner, longArtifact.slug, longProposal);
    expect(long.body.base).toMatchObject({ count: 205, truncated: true });
    expect(long.body.base?.slides).toHaveLength(200);
    expect(long.body.staged).toMatchObject({ count: 206, truncated: true });
    expect(long.body.staged?.slides).toHaveLength(200);
    expect(long.body.staged?.slides[199]?.index).toBe(200);

    // A slide larger than the per-slide budget is cut and flagged, and the equality key still
    // covers the whole slide: two slides that only differ past the cut compare as different.
    const big = 'A'.repeat(20 * 1024);
    const bigDeck = `# Big\n\n${big}\n`;
    const bigArtifact = await createArtifact(harness, owner, {
      title: 'Big slide',
      type: 'application/vnd.curio.slides',
      content: bigDeck,
    });
    const sameTail = await stage(harness, owner, bigArtifact.slug, bigDeck);
    const differentTail = await stage(harness, owner, bigArtifact.slug, `# Big\n\n${big} tail\n`);
    const same = await slideDiff(harness, owner, bigArtifact.slug, sameTail);
    const different = await slideDiff(harness, owner, bigArtifact.slug, differentTail);
    for (const side of [same.body.base?.slides[0], same.body.staged?.slides[0]]) {
      expect(side?.truncated).toBe(true);
      expect(Buffer.byteLength(side?.markdown ?? '', 'utf8')).toBeLessThanOrEqual(16 * 1024);
      expect(side?.markdown.endsWith('[truncated]')).toBe(true);
    }
    expect(same.body.base?.slides[0]?.key).toBe(same.body.staged?.slides[0]?.key);
    expect(different.body.base?.slides[0]?.key).not.toBe(different.body.staged?.slides[0]?.key);

    // Speaker notes are bounded as well and flagged apart from the Markdown cut; the key still
    // covers the whole note, so a difference only past the cut makes the slide different.
    const bigNote = 'N'.repeat(20 * 1024);
    const noteDeck = `# Titled\n\nBody.\n\n<!-- notes: ${bigNote} -->\n`;
    const noteArtifact = await createArtifact(harness, owner, {
      title: 'Big note',
      type: 'application/vnd.curio.slides',
      content: noteDeck,
    });
    const sameNote = await stage(harness, owner, noteArtifact.slug, noteDeck);
    const otherNote = await stage(harness, owner, noteArtifact.slug, `# Titled\n\nBody.\n\n<!-- notes: ${bigNote} tail -->\n`);
    const noteSame = await slideDiff(harness, owner, noteArtifact.slug, sameNote);
    const noteOther = await slideDiff(harness, owner, noteArtifact.slug, otherNote);
    for (const side of [noteSame.body.base?.slides[0], noteSame.body.staged?.slides[0]]) {
      expect(side).toMatchObject({ truncated: false, notes_truncated: true });
      expect(Buffer.byteLength(side?.notes ?? '', 'utf8')).toBeLessThanOrEqual(4 * 1024);
      expect(side?.notes?.endsWith('[truncated]')).toBe(true);
      // Only the note was cut: the Markdown is delivered intact.
      expect(side?.markdown).toContain('Body.');
    }
    expect(noteSame.body.base?.slides[0]?.key).toBe(noteSame.body.staged?.slides[0]?.key);
    expect(noteOther.body.base?.slides[0]?.key).not.toBe(noteOther.body.staged?.slides[0]?.key);
  });

  it('hashes the Markdown and notes as an unambiguous pair', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'slide-pair-owner@example.com');
    // Multiline notes make the naive `markdown + "\n" + notes` join collide: "x" with the
    // note "y\nz" and "x\ny" with the note "z" both read "x\ny\nz". The JSON pair keeps them apart.
    const plain = await createArtifact(harness, owner, {
      title: 'Pair plain',
      type: 'application/vnd.curio.slides',
      content: '# x\n\n<!-- notes: y\nz -->\n',
    });
    const plainId = await stage(harness, owner, plain.slug, '# x\n\n<!-- notes: y\nz -->\n');
    const noted = await createArtifact(harness, owner, {
      title: 'Pair noted',
      type: 'application/vnd.curio.slides',
      content: '# x\ny\n\n<!-- notes: z -->\n',
    });
    const notedId = await stage(harness, owner, noted.slug, '# a\n\n<!-- notes: b -->\n');
    const plainKey = (await slideDiff(harness, owner, plain.slug, plainId)).body.base?.slides[0]?.key;
    const notedKey = (await slideDiff(harness, owner, noted.slug, notedId)).body.base?.slides[0]?.key;
    expect(plainKey).not.toBe(notedKey);
  });
});
