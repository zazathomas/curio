/**
 * Phase 3.3 — proposal comparison metadata.
 *
 * The comparison is derived from the exact base version and the exact staged payload: hashes,
 * bounded inferred runtime references and connector tool literals, the declarations/grants the
 * artifact already has, and the live version as context only. Proposals never change grants,
 * and a pruned base fails closed instead of borrowing the live content.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

/** The shared connector tool reference schema allows 200 characters. */
const LONG_CONNECTOR_TOOL = `${'a'.repeat(60)}/${'b'.repeat(139)}`;

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface ProposalComparisonBody {
  proposal: { id: string; base_version: number };
  from: { version: number; content_sha256: string };
  to: { version: number; content_sha256: string };
  unified: string;
  additions: number;
  deletions: number;
  comparison: {
    source: {
      base: { version: number; content_sha256: string };
      staged: { version: number; content_sha256: string };
      additions: number;
      deletions: number;
      changed: boolean;
      files: { file: string; status: string }[];
    };
    inferred: {
      base_only: { api: string; capability: string; files: string[] }[];
      staged_only: { api: string; capability: string; files: string[] }[];
      unchanged: { api: string; capability: string; files: string[] }[];
      connector_tools: {
        added: string[];
        removed: string[];
        declared: string[];
        undeclared_added: string[];
        uncertain: boolean;
        truncated: boolean;
      };
      truncated: boolean;
    };
    inherited: {
      capabilities: string[];
      connector_tools: string[];
      grants: 'inherited';
      public_link: boolean;
      changes_access: false;
    };
    live: {
      version: number;
      base_is_live: boolean;
      updated_at: number;
      refresh: {
        state: 'no_schedule' | 'not_run' | 'ok' | 'error' | 'paused' | 'disabled';
        last_run_at: number | null;
        last_success_at: number | null;
        next_run_at: number | null;
      };
    };
  };
}

async function propose(
  h: Harness,
  owner: Session,
  slug: string,
  content: string,
  title = 'Compare me',
  files?: Record<string, string>,
): Promise<string> {
  const res = await webRequest(h, owner, `/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    body: { title, ...(files ? { files } : { content }) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { proposal: { id: string } }).proposal.id;
}

async function diff(h: Harness, owner: Session, slug: string, proposalId: string): Promise<ProposalComparisonBody> {
  const res = await webRequest(h, owner, `/api/v1/artifacts/${slug}/proposals/${proposalId}/diff`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ProposalComparisonBody;
}

describe('proposal comparison metadata', () => {
  it('derives new inferred runtime use and connector tools from the exact base and staged payloads', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-owner@example.com');
    const base = [
      '# Base',
      'window.curio.storage.get("draft");',
      'window.curio.connectors.call("github/search_issues", {});',
    ].join('\n');
    const artifact = await createArtifact(harness, owner, { content: base });
    await grant(harness, artifact.id, 'compare-reader@example.com', 'viewer');
    const proposal = await propose(
      harness,
      owner,
      artifact.slug,
      [
        '# Staged',
        'window.curio.storage.get("draft");',
        'window.curio.ai.complete({ messages: [] });',
        'window.curio.connectors.call("github/search_issues", {});',
        'window.curio.connectors.call("github/comment_on_issue", {});',
        'window.curio.connectors.call(toolName, {});',
      ].join('\n'),
    );

    const body = await diff(harness, owner, artifact.slug, proposal);
    expect(body.comparison.source.base).toMatchObject({ version: 1, content_sha256: body.from.content_sha256 });
    expect(body.comparison.source.staged).toMatchObject({ version: 1, content_sha256: body.to.content_sha256 });
    expect(body.comparison.source).toMatchObject({
      additions: body.additions,
      deletions: body.deletions,
      changed: true,
      files: [{ file: 'content', status: 'modified' }],
    });

    const stagedOnly = body.comparison.inferred.staged_only.map((use) => use.api);
    expect(stagedOnly).toEqual(['ai.complete']);
    const unchanged = body.comparison.inferred.unchanged.map((use) => use.api).sort();
    expect(unchanged).toEqual(['connectors.call', 'storage']);
    expect(body.comparison.inferred.base_only).toEqual([]);
    expect(body.comparison.inferred.staged_only[0]).toMatchObject({
      capability: 'ai.complete',
      files: ['content'],
    });
    expect(body.comparison.inferred.connector_tools).toMatchObject({
      added: ['github/comment_on_issue'],
      removed: [],
      declared: [],
      undeclared_added: ['github/comment_on_issue'],
      uncertain: true,
      truncated: false,
    });

    // The declaration and grant context comes from the live artifact and is explicitly unchanged.
    expect(body.comparison.inherited).toEqual({
      capabilities: [],
      connector_tools: [],
      grants: 'inherited',
      public_link: false,
      changes_access: false,
    });
    expect(body.comparison.live).toMatchObject({
      version: 1,
      base_is_live: true,
      refresh: { state: 'no_schedule', last_run_at: null, last_success_at: null, next_run_at: null },
    });

    // Naming no privilege in the source's inherited declarations is a review finding, not a grant,
    // and collaborator identities/counts are not exposed by this read.
    expect(JSON.stringify(body.comparison)).not.toContain('"changes_access":true');
    expect(JSON.stringify(body.comparison)).not.toContain('compare-reader@example.com');
  });

  it('reports only a safe refresh state, never the connector, arguments or error text', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-refresh@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# base\n' });
    const proposal = await propose(harness, owner, artifact.slug, '# proposed\n');
    const now = Date.now();
    await harness.repo.upsertRefreshSchedule({
      artifactId: artifact.id,
      connectorTool: 'github/search_issues',
      args: { q: 'private-search-term' },
      targetKind: 'storage_key',
      targetKey: 'private-target-key',
      intervalSeconds: 60,
      enabled: true,
      lastRunAt: now,
      lastStatus: 'ok',
      lastError: 'private-upstream-error',
      nextRunAt: now + 60_000,
      createdBy: owner.userId,
      updatedAt: now,
    });

    const body = await diff(harness, owner, artifact.slug, proposal);
    expect(body.comparison.live.refresh).toEqual({
      state: 'ok',
      last_run_at: now,
      last_success_at: now,
      next_run_at: now + 60_000,
    });
    const serialized = JSON.stringify(body.comparison);
    expect(serialized).not.toContain('github/search_issues');
    expect(serialized).not.toContain('private-search-term');
    expect(serialized).not.toContain('private-target-key');
    expect(serialized).not.toContain('private-upstream-error');

    await harness.repo.upsertRefreshSchedule({
      artifactId: artifact.id,
      connectorTool: 'github/search_issues',
      args: { q: 'private-search-term' },
      targetKind: 'storage_key',
      targetKey: 'private-target-key',
      intervalSeconds: 60,
      enabled: false,
      lastRunAt: now + 1,
      lastStatus: 'paused_error',
      lastError: 'private-upstream-error',
      nextRunAt: null,
      consecutiveFailures: 3,
      createdBy: owner.userId,
      updatedAt: now + 1,
    });
    const paused = await diff(harness, owner, artifact.slug, proposal);
    expect(paused.comparison.live.refresh.state).toBe('paused');
    expect(JSON.stringify(paused.comparison)).not.toContain('private-upstream-error');
  });

  it('inherits the live artifact declarations and reports live context without ever using its content as a side', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'compare-declared@example.com');
    const artifact = await createArtifact(harness, owner, {
      content: '# v1\nNo runtime calls yet.\n',
      capabilities: ['storage'],
    });
    const proposal = await propose(
      harness,
      owner,
      artifact.slug,
      '# proposed\nwindow.curio.storage.set("k", 1);\n',
    );
    // The live artifact moves on; the comparison still reports v1 as the base.
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2 live secret body\n', parent_version: 1 },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);

    const body = await diff(harness, owner, artifact.slug, proposal);
    expect(body.comparison.inherited.capabilities).toEqual(['storage']);
    expect(body.comparison.inherited.changes_access).toBe(false);
    expect(body.comparison.live).toMatchObject({ version: 2, base_is_live: false });
    expect(body.comparison.source.base).toMatchObject({ version: 1, content_sha256: body.from.content_sha256 });
    // Neither side carries the live v2 payload.
    expect(JSON.stringify(body.comparison)).not.toContain('v2 live secret body');
    expect(body.comparison.inferred.staged_only.map((use) => use.api)).toEqual(['storage']);
  });

  it('compares bundle files and keeps every source list bounded', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-bundle@example.com');
    const artifact = await createArtifact(harness, owner, {
      type: 'text/html',
      content: undefined,
      files: {
        'index.html': '<!doctype html><body>base</body>',
        'app.js': 'window.curio.download("a.csv", "x");',
      },
    });
    const proposal = await propose(
      harness,
      owner,
      artifact.slug,
      '',
      'Changed bundle',
      {
        'index.html': '<!doctype html><body>proposed</body>',
        'app.js': 'window.curio.storage.get("k");',
        'data.js': 'window.curio.storage.set("k", 2);',
      },
    );
    const body = await diff(harness, owner, artifact.slug, proposal);
    expect(body.comparison.source.base.version).toBe(1);
    expect(body.comparison.source.changed).toBe(true);
    expect(body.comparison.source.files).toEqual([
      { file: 'app.js', status: 'modified' },
      { file: 'data.js', status: 'added' },
      { file: 'index.html', status: 'modified' },
    ]);
    expect(body.comparison.inferred.base_only.map((use) => use.api)).toEqual(['downloads']);
    expect(body.comparison.inferred.staged_only.map((use) => use.api)).toEqual(['storage']);
    expect(body.comparison.inferred.connector_tools.added.length).toBeLessThanOrEqual(32);
    expect(body.comparison.inferred.truncated).toBe(false);
    expect(body.comparison.source.files.length).toBeLessThanOrEqual(100);
  });

  it('lists a late change ahead of unchanged paths and reports totals for the entire bundle', async () => {
    harness = await createHarness({ env: { MAX_BUNDLE_FILES: '150' } });
    const owner = await signIn(harness, 'compare-large@example.com');
    const files: Record<string, string> = { 'index.html': '<p>base</p>', 'z.js': 'const x=1;' };
    for (let i = 0; i < 99; i++) files['f' + i + '.js'] = '// unchanged';
    const artifact = await createArtifact(harness, owner, { type: 'text/html', content: undefined, files });
    const id = await propose(harness, owner, artifact.slug, '', 'Only z changed', { ...files, 'z.js': 'const x=2;' });
    const { source } = (await diff(harness, owner, artifact.slug, id)).comparison;
    expect(source.files).toHaveLength(100);
    expect(source.files[0]).toEqual({ file: 'z.js', status: 'modified' });
    expect(source).toMatchObject({
      files_truncated: true, file_totals: { modified: 1, added: 0, removed: 0, unchanged: 100 },
    });
  });

  it('signals clipped API locations without implying connector inference was incomplete', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-locations@example.com');
    const files: Record<string, string> = { 'index.html': '<p>base</p>' };
    const artifact = await createArtifact(harness, owner, { type: 'text/html', content: undefined, files });
    for (let i = 0; i < 13; i++) files['file' + i + '.js'] = 'window.curio.storage.get("sample");';
    const id = await propose(harness, owner, artifact.slug, '', 'Storage', files);
    const { inferred } = (await diff(harness, owner, artifact.slug, id)).comparison;
    expect(inferred.staged_only[0]).toMatchObject({ api: 'storage', total_files: 13, files_truncated: true });
    expect(inferred.staged_only[0]?.files).toHaveLength(12);
    expect(inferred.truncated).toBe(true);
    expect(inferred.connector_tools.truncated).toBe(false);
    expect(inferred.connector_tools.uncertain).toBe(false);
  });

  it('keeps a 200-character connector tool reference in inference', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-long-tool@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# base\n' });
    const proposal = await propose(
      harness,
      owner,
      artifact.slug,
      `# staged\nwindow.curio.connectors.call("${LONG_CONNECTOR_TOOL}", {});\n`,
    );

    expect(LONG_CONNECTOR_TOOL).toHaveLength(200);
    const body = await diff(harness, owner, artifact.slug, proposal);
    expect(body.comparison.inferred.connector_tools.added).toEqual([LONG_CONNECTOR_TOOL]);
    expect(body.comparison.inferred.connector_tools.undeclared_added).toEqual([LONG_CONNECTOR_TOOL]);
    expect(body.comparison.inferred.connector_tools.uncertain).toBe(false);
    expect(body.comparison.inferred.connector_tools.truncated).toBe(false);
  });

  it('fails closed when the immutable base is pruned instead of substituting live content', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'compare-pruned@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# base\n' });
    const proposal = await propose(harness, owner, artifact.slug, '# proposed\n');
    const live = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# live content that must never stand in\n', parent_version: 1 },
    });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(await harness.repo.deleteVersion(artifact.id, 1)).toBe(true);

    const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposal}/diff`);
    expect(res.status).toBe(404);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('live content that must never stand in');
    expect(text).not.toContain('proposed');
  });
});
