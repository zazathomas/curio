/**
 * Version author visibility (AC-8): signed-in callers who may read history with a role get
 * the author's email (one batched lookup), while public-link and anonymous callers never
 * receive any address.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface VersionRow {
  version: number;
  author_id: string | null;
  author_email?: string | null;
}

async function versions(h: Harness, path: string, session?: Session): Promise<{
  status: number;
  body: Record<string, unknown>;
  text: string;
}> {
  if (session) {
    const res = await webRequest(h, session, path);
    return { status: res.status, body: res.body as Record<string, unknown>, text: JSON.stringify(res.body) };
  }
  const res = await h.app.fetch(new Request(`http://localhost:3000${path}`));
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown>, text };
}

describe('version author email visibility', () => {
  it('returns author_email to signed-in owner, editor, and viewer roles only', async () => {
    const h = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    harness = h;
    const owner = await signIn(h, 'version-owner@example.com');
    const editor = await signIn(h, 'version-editor@example.com');
    const viewer = await signIn(h, 'version-viewer@example.com');
    const outsider = await signIn(h, 'version-outsider@example.com');
    const { slug, id } = await createArtifact(h, owner, { title: 'Author visibility' });
    await grant(h, id, editor.email, 'editor');
    await grant(h, id, viewer.email, 'viewer');

    for (const session of [owner, editor, viewer]) {
      const res = await versions(h, `/api/v1/artifacts/${slug}/versions`, session);
      expect(res.status, res.text).toBe(200);
      const rows = res.body.versions as VersionRow[];
      expect(rows[0]?.author_email).toBe(owner.email);
      expect(rows[0]?.author_id).toBe(owner.userId);
    }

    // Publish a second version by the editor; each row gets its own author's email in one batch.
    const update = await webRequest(h, editor, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    const after = await versions(h, `/api/v1/artifacts/${slug}/versions`, viewer);
    expect(after.status).toBe(200);
    const rows = after.body.versions as VersionRow[];
    expect(rows.map((row) => [row.version, row.author_email])).toEqual([
      [2, editor.email],
      [1, owner.email],
    ]);

    // A public link visitor (even signed in without a role) and an anonymous reader get no
    // history at all, so no address can leak (AC-8).
    expect((await webRequest(h, owner, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      body: { public: true },
    })).status).toBe(200);
    const publicAsOutsider = await versions(h, `/api/v1/artifacts/${slug}/versions`, outsider);
    expect(publicAsOutsider.status).toBe(403);
    expect(publicAsOutsider.text).not.toContain(owner.email);
    expect(publicAsOutsider.text).not.toContain(editor.email);
    const anonymous = await versions(h, `/api/v1/artifacts/${slug}/versions`);
    expect(anonymous.status).toBe(403);
    expect(anonymous.text).not.toContain(owner.email);
  });
});
