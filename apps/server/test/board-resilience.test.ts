import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const INITIAL_BOARD = {
  version: 1 as const,
  columns: [
    { id: 'todo', title: 'To Do' },
    { id: 'in_review', title: 'In Review' },
    { id: 'done', title: 'Done' },
  ],
  cards: [
    { id: 'c1', column_id: 'todo', title: 'Audit CSP', assignee: '@pi-sec' },
    { id: 'c2', column_id: 'todo', title: 'Polish docs', assignee: 'alice@example.com' },
  ],
};

describe('Task board resilience (rolling versions + 3-way card merge)', () => {
  it('rolls past an explicit 5-version cap without deadlocking and merges concurrent disjoint card edits', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-res@example.com');
    const created = await createArtifact(harness, owner, {
      title: 'Agent Queue',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
      max_versions: 5,
    });

    // 1. Disjoint concurrent updates on v1: writer A moves c1 -> in_review, writer B moves c2 -> done (both based on v1).
    const moveA = {
      ...INITIAL_BOARD,
      cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'in_review' }, INITIAL_BOARD.cards[1]!],
    };
    const resA = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(moveA, null, 2), change_note: 'Agent moved c1' },
    });
    expect(resA.status).toBe(200);

    const moveB = {
      ...INITIAL_BOARD,
      cards: [INITIAL_BOARD.cards[0]!, { ...INITIAL_BOARD.cards[1]!, column_id: 'done' }],
    };
    const resB = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(moveB, null, 2), change_note: 'Human moved c2' },
    });
    expect(resB.status, JSON.stringify(resB.body)).toBe(200);

    // Both moves are preserved in v3!
    const afterMerge = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`);
    const mergedDoc = JSON.parse((afterMerge.body as { version: { content: string } }).version.content) as typeof INITIAL_BOARD;
    expect(mergedDoc.cards.find((c) => c.id === 'c1')?.column_id).toBe('in_review');
    expect(mergedDoc.cards.find((c) => c.id === 'c2')?.column_id).toBe('done');

    // 2. Conflicting update on the SAME card (c1) still returns 409 version_conflict.
    const conflictMove = {
      ...INITIAL_BOARD,
      cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'done' }, INITIAL_BOARD.cards[1]!],
    };
    const resConflict = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(conflictMove, null, 2) },
    });
    expect(resConflict.status).toBe(409);

    // 3. Rolling version pruning: 6 more card moves (total v9) never hit 422 version_limit_reached.
    let currentVersion = 3;
    let doc = mergedDoc;
    for (let i = 0; i < 6; i += 1) {
      doc = {
        ...doc,
        cards: [...doc.cards, { id: `extra-${i}`, column_id: 'todo', title: `Card ${i}`, assignee: '@pi' }],
      };
      const put = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
        method: 'PUT',
        body: { parent_version: currentVersion, content: JSON.stringify(doc, null, 2) },
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      currentVersion = (put.body as { version: number }).version;
    }
    expect(currentVersion).toBe(9);
    const versions = await harness.repo.listVersionMetadata(created.id);
    expect(versions.length).toBeLessThanOrEqual(5);
  });

  it('merges stale curio_patch calls on disjoint cards and rejects same-card conflicts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-patch@example.com');
    const created = await createArtifact(harness, owner, {
      title: 'Patch Queue',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
    });

    // Writer A updates c1 -> in_review (v2).
    const moveA = {
      ...INITIAL_BOARD,
      cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'in_review' }, INITIAL_BOARD.cards[1]!],
    };
    const resA = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(moveA, null, 2) },
    });
    expect(resA.status).toBe(200);

    // Agent patches c2 -> done against stale parent_version 1 -> 3-way merges into v3.
    const patchRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 1,
        patches: [
          {
            search: '"id": "c2",\n      "column_id": "todo"',
            replace: '"id": "c2",\n      "column_id": "done"',
          },
        ],
        change_note: 'Agent finished c2',
      },
    });
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
    expect((patchRes.body as { version: number }).version).toBe(3);

    const fetched = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`);
    const doc = JSON.parse((fetched.body as { version: { content: string } }).version.content) as typeof INITIAL_BOARD;
    expect(doc.cards.find((c) => c.id === 'c1')?.column_id).toBe('in_review');
    expect(doc.cards.find((c) => c.id === 'c2')?.column_id).toBe('done');

    // Conflicting PATCH on c1 against stale parent_version 1 returns 409.
    const conflictPatch = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 1,
        patches: [
          {
            search: '"id": "c1",\n      "column_id": "todo"',
            replace: '"id": "c1",\n      "column_id": "done"',
          },
        ],
      },
    });
    expect(conflictPatch.status).toBe(409);
  });

  it('handles max_versions = 1 without deadlocking, supports restore() at an explicit cap 5, and short-circuits no-op updates', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-cap1@example.com');

    // 1. Board with max_versions = 1 rolls forward cleanly on both PUT and PATCH.
    const singleCap = await createArtifact(harness, owner, {
      title: 'Single Cap Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
      max_versions: 1,
    });

    const v2Doc = {
      ...INITIAL_BOARD,
      cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'in_review' }, INITIAL_BOARD.cards[1]!],
    };
    const putV2 = await webRequest(harness, owner, `/api/v1/artifacts/${singleCap.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(v2Doc, null, 2) },
    });
    expect(putV2.status, JSON.stringify(putV2.body)).toBe(200);
    expect((putV2.body as { version: number }).version).toBe(2);
    expect((await harness.repo.listVersionMetadata(singleCap.id)).map((v) => v.version)).toEqual([2]);

    const patchV3 = await webRequest(harness, owner, `/api/v1/artifacts/${singleCap.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 2,
        patches: [
          {
            search: '"id": "c2",\n      "column_id": "todo"',
            replace: '"id": "c2",\n      "column_id": "done"',
          },
        ],
      },
    });
    expect(patchV3.status, JSON.stringify(patchV3.body)).toBe(200);
    expect((patchV3.body as { version: number }).version).toBe(3);
    expect((await harness.repo.listVersionMetadata(singleCap.id)).map((v) => v.version)).toEqual([3]);

    // 2. No-op PUT with identical board JSON (different whitespace) returns current version without minting/pruning.
    const v3View = await webRequest(harness, owner, `/api/v1/artifacts/${singleCap.slug}`);
    const v3Content = (v3View.body as { version: { content: string } }).version.content;
    const noopPut = await webRequest(harness, owner, `/api/v1/artifacts/${singleCap.slug}`, {
      method: 'PUT',
      body: { parent_version: 3, content: JSON.stringify(JSON.parse(v3Content)) },
    });
    expect(noopPut.status, JSON.stringify(noopPut.body)).toBe(200);
    expect((noopPut.body as { version: number }).version).toBe(3);
    expect((await harness.repo.listVersionMetadata(singleCap.id)).map((v) => v.version)).toEqual([3]);

    // 3. restore() on a board at an explicit cap 5 rolls cleanly instead of throwing 422.
    const cap5 = await createArtifact(harness, owner, {
      title: 'Restore At Cap 5',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
      max_versions: 5,
    });
    let doc = INITIAL_BOARD;
    for (let v = 1; v < 5; v += 1) {
      doc = {
        ...doc,
        cards: [...doc.cards, { id: `r-${v}`, column_id: 'todo', title: `Round ${v}`, assignee: '@pi' }],
      };
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${cap5.slug}`, {
        method: 'PUT',
        body: { parent_version: v, content: JSON.stringify(doc, null, 2) },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    expect(await harness.repo.listVersionMetadata(cap5.id)).toHaveLength(5);

    const restored = await webRequest(harness, owner, `/api/v1/artifacts/${cap5.slug}/restore`, {
      method: 'POST',
      body: { version: 2 },
    });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect((restored.body as { version: number }).version).toBe(6);
    const afterRestoreVersions = await harness.repo.listVersionMetadata(cap5.id);
    expect(afterRestoreVersions).toHaveLength(5);
    expect(afterRestoreVersions.map((v) => v.version).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6]);

    // 4. Losing CAS race at cap 5 must NOT prune any historical versions before commitVersion succeeds.
    const origCommit = harness.repo.commitVersion.bind(harness.repo);
    harness.repo.commitVersion = async () => false;
    try {
      const racingDoc = {
        ...INITIAL_BOARD,
        cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'done' }, INITIAL_BOARD.cards[1]!],
      };
      const lostRace = await webRequest(harness, owner, `/api/v1/artifacts/${cap5.slug}`, {
        method: 'PUT',
        body: { parent_version: 6, content: JSON.stringify(racingDoc, null, 2) },
      });
      expect(lostRace.status).toBe(409);
    } finally {
      harness.repo.commitVersion = origCommit;
    }
    const afterLostRace = await harness.repo.listVersionMetadata(cap5.id);
    expect(afterLostRace.map((v) => v.version).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6]);
  });

  it('rejects javascript: links and parent_id cycles on create and update', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-sec@example.com');

    const badLink = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Bad Links',
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({
          ...INITIAL_BOARD,
          cards: [{ ...INITIAL_BOARD.cards[0]!, links: ['javascript:alert(1)'] }],
        }),
      },
    });
    expect(badLink.status).toBe(422);
    expect((badLink.body as { error: string }).error).toBe('board_invalid');

    const credLink = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Cred Links',
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({
          ...INITIAL_BOARD,
          cards: [{ ...INITIAL_BOARD.cards[0]!, links: ['https://trusted.com@evil.com/'] }],
        }),
      },
    });
    expect(credLink.status).toBe(422);
    expect((credLink.body as { error: string }).error).toBe('board_invalid');

    const cycleCreate = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Cycle Board',
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({
          ...INITIAL_BOARD,
          cards: [
            { id: 'c1', column_id: 'todo', title: 'A', parent_id: 'c2' },
            { id: 'c2', column_id: 'todo', title: 'B', parent_id: 'c1' },
          ],
        }),
      },
    });
    expect(cycleCreate.status).toBe(422);
    expect((cycleCreate.body as { error: string }).error).toBe('board_invalid');
  });

  it('uses effectiveParentVersion when staging merged board updates as proposals', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-prop-owner@example.com');
    const editor = await signIn(harness, 'board-prop-editor@example.com');
    const created = await createArtifact(harness, owner, {
      title: 'Locked Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
    });
    await grant(harness, created.id, editor.email, 'editor');

    // Enable proposal lock so non-owner editor writes stage as proposals.
    const lockRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(lockRes.status, JSON.stringify(lockRes.body)).toBe(200);

    // Owner advances board to v2 (c1 -> in_review).
    const v2Doc = {
      ...INITIAL_BOARD,
      cards: [{ ...INITIAL_BOARD.cards[0]!, column_id: 'in_review' }, INITIAL_BOARD.cards[1]!],
    };
    const ownerPut = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(v2Doc, null, 2) },
    });
    expect(ownerPut.status).toBe(200);

    // Editor edits c2 based on stale v1 -> 3-way merges against v2 and stages proposal with base_version = 2.
    const editorDoc = {
      ...INITIAL_BOARD,
      cards: [INITIAL_BOARD.cards[0]!, { ...INITIAL_BOARD.cards[1]!, column_id: 'done' }],
    };
    const propRes = await webRequest(harness, editor, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(editorDoc, null, 2) },
    });
    expect(propRes.status, JSON.stringify(propRes.body)).toBe(200);
    const propBody = propRes.body as { status?: string; base_version?: number; proposal_id?: string };
    expect(propBody.status).toBe('proposal_created');
    expect(propBody.base_version).toBe(2);
    expect(propBody.proposal_id).toBeTruthy();
    const storedProposal = await harness.repo.findProposal(propBody.proposal_id!);
    expect(storedProposal?.baseVersion).toBe(2);
    const proposedDoc = JSON.parse(storedProposal?.content ?? '{}') as typeof INITIAL_BOARD;
    expect(proposedDoc.cards.find((c) => c.id === 'c1')?.column_id).toBe('in_review');
    expect(proposedDoc.cards.find((c) => c.id === 'c2')?.column_id).toBe('done');
  });

  it('inherits board_card anchor onto threaded replies when anchor is omitted', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-reply@example.com');
    const created = await createArtifact(harness, owner, {
      title: 'Anchored Replies Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(INITIAL_BOARD, null, 2),
    });

    const cardAnchor = { kind: 'board_card', cardId: 'c1', cardTitle: 'Audit CSP' };
    const rootRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec Please audit CSP.', anchor: cardAnchor, send_to_agent: true },
    });
    expect(rootRes.status, JSON.stringify(rootRes.body)).toBe(201);
    const rootId = (rootRes.body as { comment: { id: string } }).comment.id;

    // Reply omits `anchor` -> must inherit `board_card` anchor from parent.
    const replyRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec Also check frame-ancestors.', parent_id: rootId, send_to_agent: true },
    });
    expect(replyRes.status, JSON.stringify(replyRes.body)).toBe(201);
    const reply = (replyRes.body as { comment: { id: string; anchor_kind: string | null; anchor: Record<string, unknown> | null } }).comment;
    expect(reply.anchor_kind).toBe('board_card');
    expect(reply.anchor).toEqual(cardAnchor);

    // Nested reply-to-reply also inherits the `board_card` anchor.
    const nestedRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}/comments`, {
      method: 'POST',
      body: { body: 'Follow-up note', parent_id: reply.id },
    });
    expect(nestedRes.status, JSON.stringify(nestedRes.body)).toBe(201);
    const nested = (nestedRes.body as { comment: { anchor_kind: string | null; anchor: Record<string, unknown> | null } }).comment;
    expect(nested.anchor_kind).toBe('board_card');
    expect(nested.anchor).toEqual(cardAnchor);

    // Artifact GET with include_comments=true returns all three with the board_card anchor.
    const artifactView = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}?include_comments=true`);
    expect(artifactView.status).toBe(200);
    const comments = (artifactView.body as { comments: { anchor_kind: string | null; anchor: Record<string, unknown> | null }[] }).comments;
    expect(comments).toHaveLength(3);
    for (const c of comments) {
      expect(c.anchor_kind).toBe('board_card');
      expect(c.anchor).toEqual(cardAnchor);
    }
  });
});
