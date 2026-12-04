/**
 * Regression tests for P2-2 (PNG export), P2-3 (Markdown -> PPTX), and P2-4 (JSON -> XLSX).
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import type { ExportArtifactPayload } from '@curio/shared';
import { convert, convertPng, convertPptx, convertXlsx, UnsupportedExportError } from '../src/converters.js';
import { ExportService } from '../../server/src/services/export.js';
import { ServiceError } from '../../server/src/services/errors.js';
import type { AppConfig } from '../../server/src/config.js';
import type { Actor } from '../../server/src/context.js';
import type { Repo } from '../../server/src/db/repo.js';
import type { Artifact, ArtifactVersion } from '../../server/src/db/types.js';
import type { Logger } from '../../server/src/logger.js';
import type { PolicyService, PolicyValues } from '../../server/src/services/policy.js';
import type { ArtifactService } from '../../server/src/services/artifacts.js';

function makeArtifact(overrides: Partial<ExportArtifactPayload> = {}): ExportArtifactPayload {
  return {
    slug: 'checklist-fix-1234',
    title: 'Checklist Fix Artifact',
    type: 'text/markdown',
    version: 1,
    language: null,
    content: '',
    files: null,
    ...overrides,
  };
}

async function readZipTexts(data: Buffer): Promise<Record<string, string>> {
  const zip = await JSZip.loadAsync(data);
  const out: Record<string, string> = {};
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    out[name] = await entry.async('string');
  }
  return out;
}

describe('P2-2: PNG export across SVG, Excalidraw, and HTML-renderable artifact types', () => {
  const PNG_MAGIC_HEX = '89504e470d0a1a0a';

  it.each([
    {
      label: 'text/markdown',
      artifact: makeArtifact({
        type: 'text/markdown',
        content: '# Markdown Title\n\nSome **bold** text and `inline` code.\n\n- item 1\n- item 2\n',
      }),
    },
    {
      label: 'application/vnd.curio.mermaid',
      artifact: makeArtifact({
        type: 'application/vnd.curio.mermaid',
        content: 'graph TD\n  A[Start] --> B[Finish]\n',
      }),
    },
    {
      label: 'application/json',
      artifact: makeArtifact({
        type: 'application/json',
        content: JSON.stringify({ status: 'ok', items: [1, 2, 3] }, null, 2),
      }),
    },
    {
      label: 'text/html',
      artifact: makeArtifact({
        type: 'text/html',
        content: '<h1>HTML</h1><p>Rendered safely</p><script>window.__ran = true;</script>',
      }),
    },
    {
      label: 'application/vnd.curio.slides',
      artifact: makeArtifact({
        type: 'application/vnd.curio.slides',
        content: '# Slide 1\n\nHello\n\n---\n\n# Slide 2\n\nWorld\n',
      }),
    },
    {
      label: 'application/vnd.curio.react',
      artifact: makeArtifact({
        type: 'application/vnd.curio.react',
        files: { 'App.tsx': 'export default function App() { return <div>Hi</div>; }' },
      }),
    },
    {
      label: 'application/vnd.curio.code',
      artifact: makeArtifact({
        type: 'application/vnd.curio.code',
        language: 'typescript',
        content: 'export const answer = 42;\n',
      }),
    },
    {
      label: 'text/csv',
      artifact: makeArtifact({
        type: 'text/csv',
        content: 'name,score\nAlice,95\nBob,88\n',
      }),
    },
    {
      label: 'text/plain',
      artifact: makeArtifact({
        type: 'text/plain',
        content: 'Plain text content\nLine 2\n',
      }),
    },
    {
      label: 'application/vnd.curio.board+json',
      artifact: makeArtifact({
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({ columns: [{ id: 'todo', title: 'Todo' }], cards: [] }),
      }),
    },
  ])('renders $label to a valid PNG via headless Chromium', async ({ artifact }) => {
    const output = await convert({
      job_id: '00000000-0000-4000-8000-000000000001',
      format: 'png',
      artifacts: [artifact],
    });
    expect(output.mime).toBe('image/png');
    expect(output.filename).toBe(`${artifact.slug}-v${artifact.version}.png`);
    expect(output.data.subarray(0, 8).toString('hex')).toBe(PNG_MAGIC_HEX);
    expect(output.data.byteLength).toBeGreaterThan(200);
  });

  it('continues to render SVG and Excalidraw to valid PNG via sharp', async () => {
    const svgOut = await convertPng(
      makeArtifact({
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="15" fill="#10b981"/></svg>',
      }),
    );
    expect(svgOut.data.subarray(0, 8).toString('hex')).toBe(PNG_MAGIC_HEX);

    const excalidrawOut = await convertPng(
      makeArtifact({
        type: 'application/vnd.excalidraw+json',
        content: JSON.stringify({
          type: 'excalidraw',
          version: 2,
          elements: [{ id: 'rect1', type: 'rectangle', x: 10, y: 10, width: 100, height: 50 }],
        }),
      }),
    );
    expect(excalidrawOut.data.subarray(0, 8).toString('hex')).toBe(PNG_MAGIC_HEX);
  });

  it.each([
    {
      label: 'text/html (single-file full document)',
      artifact: makeArtifact({
        type: 'text/html',
        content:
          '<!doctype html><html><head><style>body{background:#f8fafc;margin:0;padding:24px}</style></head><body><h1>Single HTML</h1></body></html>',
      }),
    },
    {
      label: 'text/html (multi-file bundle)',
      artifact: makeArtifact({
        type: 'text/html',
        content: null,
        files: {
          'index.html':
            '<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><main class="card">Bundled HTML</main></body></html>',
          'styles.css': '.card { padding: 20px; border: 1px solid #cbd5e1; }',
        },
      }),
    },
    {
      label: 'text/html (zero-height body fallback)',
      artifact: makeArtifact({
        type: 'text/html',
        content: '<!doctype html><html><body style="height:0;max-height:0;margin:0;overflow:hidden"></body></html>',
      }),
    },
    {
      label: 'application/vnd.curio.react (single-file content)',
      artifact: makeArtifact({
        type: 'application/vnd.curio.react',
        content: 'export default function App() { return <section>Single React</section>; }',
        files: null,
      }),
    },
    {
      label: 'application/vnd.curio.react (multi-file bundle)',
      artifact: makeArtifact({
        type: 'application/vnd.curio.react',
        content: null,
        files: {
          'App.tsx': 'import { Card } from "./Card"; export default function App() { return <Card />; }',
          'Card.tsx': 'export function Card() { return <div>Card</div>; }',
        },
      }),
    },
    {
      label: 'text/markdown',
      artifact: makeArtifact({
        type: 'text/markdown',
        content: '# Regression\n\nMarkdown PNG check.\n',
      }),
    },
    {
      label: 'application/vnd.curio.mermaid',
      artifact: makeArtifact({
        type: 'application/vnd.curio.mermaid',
        content: 'sequenceDiagram\n  Alice->>Bob: Hello\n',
      }),
    },
    {
      label: 'application/vnd.curio.board+json',
      artifact: makeArtifact({
        type: 'application/vnd.curio.board+json',
        content: JSON.stringify({
          columns: [{ id: 'backlog', title: 'Backlog' }],
          cards: [{ id: 'c1', columnId: 'backlog', title: 'Fix PNG export' }],
        }),
      }),
    },
    {
      label: 'image/svg+xml (valid SVG)',
      artifact: makeArtifact({
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#2563eb"/></svg>',
      }),
    },
    {
      label: 'image/svg+xml (empty content)',
      artifact: makeArtifact({
        type: 'image/svg+xml',
        content: '',
      }),
    },
    {
      label: 'image/svg+xml (empty <svg></svg>)',
      artifact: makeArtifact({
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      }),
    },
    {
      label: 'image/svg+xml (zero-size width/height/viewBox)',
      artifact: makeArtifact({
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" viewBox="0 0 0 0"></svg>',
      }),
    },
  ])('Bug #5 regression: convertPng returns valid PNG magic bytes for $label', async ({ artifact }) => {
    const output = await convertPng(artifact);
    expect(output.mime).toBe('image/png');
    expect(output.filename).toBe(`${artifact.slug}-v${artifact.version}.png`);
    expect(output.data.subarray(0, 8).toString('hex')).toBe(PNG_MAGIC_HEX);
    expect(output.data.byteLength).toBeGreaterThan(100);
  });
});

describe('P2-3: Markdown -> PPTX conversion', () => {
  it('splits Markdown on # / ## headings, preserves intro slide, and strips Markdown syntax', async () => {
    const markdown = [
      'Introductory **overview** with [documentation](https://example.com) and `inline_code`.',
      '',
      '# Section A',
      '',
      'First *highlighted* point.',
      '',
      '- Bullet **one** with `alpha`',
      '* Bullet two with [a link](https://example.org/path_name)',
      '1. Ordered item one',
      '',
      '## Section B',
      '',
      '### Nested Subheading',
      '',
      '```python',
      '# comment inside code block should not split slides',
      'print("ok")',
      '```',
      '',
      '> Quoted insight',
    ].join('\n');

    const output = await convertPptx(
      makeArtifact({
        title: 'Quarterly Review',
        type: 'text/markdown',
        content: markdown,
      }),
    );

    const entries = await readZipTexts(output.data);
    const slideNames = Object.keys(entries)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort();
    expect(slideNames).toHaveLength(3);
    expect(entries['docProps/app.xml']).toContain('<Slides>3</Slides>');

    const slide1 = entries['ppt/slides/slide1.xml'] ?? '';
    const slide2 = entries['ppt/slides/slide2.xml'] ?? '';
    const slide3 = entries['ppt/slides/slide3.xml'] ?? '';

    expect(slide1).toContain('Quarterly Review');
    expect(slide1).toContain('Introductory overview with documentation and inline_code.');

    expect(slide2).toContain('Section A');
    expect(slide2).toContain('First highlighted point.');
    expect(slide2).toContain('Bullet one with alpha');
    expect(slide2).toContain('Bullet two with a link');
    expect(slide2).toContain('Ordered item one');

    expect(slide3).toContain('Section B');
    expect(slide3).toContain('Nested Subheading');
    expect(slide3).toContain('print(&quot;ok&quot;)');
    expect(slide3).toContain('Quoted insight');

    for (const slideName of slideNames) {
      const xml = entries[slideName] ?? '';
      expect(xml).not.toContain('## ');
      expect(xml).not.toContain('### ');
      expect(xml).not.toContain('**');
      expect(xml).not.toContain('`');
      expect(xml).not.toContain('https://example.com');
      expect(xml).not.toContain('https://example.org/path_name');
    }
  });

  it('starts directly on slide 1 when there is no intro content before the first heading', async () => {
    const output = await convertPptx(
      makeArtifact({
        title: 'Ignored Fallback',
        type: 'text/markdown',
        content: '# Slide One\n\nAlpha\n\n## Slide Two\n\nBeta\n',
      }),
    );
    const entries = await readZipTexts(output.data);
    const slideNames = Object.keys(entries).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slideNames).toHaveLength(2);
    expect(entries['ppt/slides/slide1.xml']).toContain('Slide One');
    expect(entries['ppt/slides/slide2.xml']).toContain('Slide Two');
  });
});

describe('P2-4: JSON -> XLSX conversion and unsupported propagation', () => {
  it('builds a multi-column neutralized worksheet for an array of flat objects', async () => {
    const rows = [
      { name: 'Alice', score: 10, active: true, formula: '=SUM(A1:A2)' },
      { name: '=Evil', extra: '+cmd', score: 20, nullable: null },
    ];
    const output = await convertXlsx(
      makeArtifact({
        type: 'application/json',
        content: JSON.stringify(rows, null, 2),
      }),
    );

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(output.data as unknown as never);
    const sheet = workbook.worksheets[0];
    expect(sheet).toBeDefined();

    const row1 = sheet!.getRow(1).values.slice(1);
    const row2 = sheet!.getRow(2).values.slice(1);
    const row3 = sheet!.getRow(3).values.slice(1);
    expect(row1).toEqual(['name', 'score', 'active', 'formula', 'extra', 'nullable']);
    expect(row2).toEqual(['Alice', 10, true, "'=SUM(A1:A2)", '', '']);
    expect(row3).toEqual(["'=Evil", 20, '', '', "'+cmd", '']);
  });

  it('neutralizes formula-prefixed JSON header keys', async () => {
    const output = await convertXlsx(
      makeArtifact({
        type: 'application/json',
        content: JSON.stringify([{ '=bad': '@val', '+ok': '-1' }]),
      }),
    );
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(output.data as unknown as never);
    const sheet = workbook.worksheets[0]!;
    expect(sheet.getRow(1).values.slice(1)).toEqual(["'=bad", "'+ok"]);
    expect(sheet.getRow(2).values.slice(1)).toEqual(["'@val", "'-1"]);
  });

  it.each([
    { label: 'plain object', content: JSON.stringify({ probe: false, items: [1, 2] }) },
    { label: 'nested object in array', content: JSON.stringify([{ a: { nested: true } }]) },
    { label: 'nested array in object', content: JSON.stringify([{ tags: ['a', 'b'] }]) },
    { label: 'empty array', content: '[]' },
    { label: 'array of scalars', content: '[1, 2, 3]' },
    { label: 'array of empty objects', content: '[{}]' },
    { label: 'invalid JSON', content: '{not json' },
  ])('rejects $label with an explicit unsupported error', async ({ content }) => {
    await expect(
      convertXlsx(makeArtifact({ type: 'application/json', content })),
    ).rejects.toMatchObject({
      status: 400,
      code: 'unsupported',
    });

    try {
      await convertXlsx(makeArtifact({ type: 'application/json', content }));
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedExportError);
      expect((error as Error).message.toLowerCase()).toContain('array of flat objects');
    }
  });

  it('propagates unsupported from worker through ExportService as 400 ServiceError', async () => {
    const artifactRow: Artifact = {
      id: 'art-1',
      slug: 'nested-json-1',
      ownerId: 'user-1',
      folderId: null,
      currentVersion: 1,
      maxVersions: null,
      isPublic: false,
      publicEmbedEnabled: false,
      agentShareLock: false,
      agentProposalLock: false,
      forkingDisabled: false,
      forkedFromId: null,
      forkedFromVersion: null,
      capabilities: [],
      deletedAt: null,
      legalHold: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const versionRow: ArtifactVersion = {
      id: 'ver-1',
      artifactId: 'art-1',
      version: 1,
      title: 'Nested JSON',
      description: null,
      icon: null,
      tags: [],
      type: 'application/json',
      language: null,
      content: JSON.stringify({ probe: false, items: [1, 2] }),
      files: null,
      contentSha256: 'abc',
      sizeBytes: 30,
      capabilities: [],
      changeNote: null,
      createdBy: 'user-1',
      createdAt: 1,
      expiresAt: null,
    };
    const repo = {
      findArtifactBySlug: async () => artifactRow,
      findVersion: async () => versionRow,
      allEmailsForUser: async () => ['owner@example.com'],
      findGrant: async () => null,
      findGroupGrantForUser: async () => null,
      findFolderGrantForUser: async () => null,
      listAudit: async () => [],
      insertAudit: async () => undefined,
      withSerializedAudit: async (fn: (tx: unknown) => Promise<void>) => fn(undefined),
      lastAuditHash: async () => null,
    } as unknown as Repo;

    const policyValues: PolicyValues = {
      MAX_CONTENT_BYTES: 10_485_760,
      MAX_RENDERED_BYTES: 16_777_216,
      MAX_BUNDLE_FILES: 50,
      MAX_VERSIONS_PER_ARTIFACT: 10,
      MAX_ASSET_BYTES: 10_485_760,
      MAX_DOWNLOAD_BYTES: 50_000_000,
      MAX_STORAGE_BYTES_PER_ARTIFACT: 1_048_576,
      CAP_STORAGE: false,
      CAP_AI_COMPLETE: false,
      CAP_CONNECTORS: false,
      CAP_DOWNLOADS: true,
      POLICY_PUBLIC_LINKS: false,
      POLICY_ANON_READ: false,
      POLICY_EMBED: false,
      ALLOW_EXTERNAL_SHARES: false,
      SECRET_SCAN_MODE: 'block',
      USER_DAILY_TOKENS: 0,
      RETENTION_DAYS: 0,
      CDN_ALLOWLIST: [],
      ALLOWED_EMAIL_DOMAINS: [],
      EMBED_FRAME_ANCESTORS: [],
    };
    const policy = { get: async () => policyValues } as unknown as PolicyService;
    const config = {
      NODE_ENV: 'test',
      EXPORT_WORKER_MODE: 'process',
      EXPORT_WORKER_ENTRY: path.resolve(process.cwd(), 'apps/export-worker/src/index.ts'),
      EXPORT_WORKER_TIMEOUT_MS: 30_000,
      EXPORT_WORKER_MAX_MEMORY_MB: 512,
      EXPORT_QUEUE_DIR: '/tmp',
      CHROMIUM_PATH: undefined,
    } as unknown as AppConfig;
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as Logger;
    const artifacts = {} as unknown as ArtifactService;

    const service = new ExportService({ repo, policy, config, logger, artifacts });
    const actor: Actor = {
      kind: 'user',
      userId: 'user-1',
      email: 'owner@example.com',
      isOperator: false,
      via: 'agent',
      scopes: ['curio:read', 'curio:export'],
      artifactScope: null,
      clientName: 'vitest',
      sessionId: null,
      ip: '127.0.0.1',
      userAgent: 'vitest',
    };

    let caught: unknown;
    try {
      await service.exportArtifact(actor, 'nested-json-1', { format: 'xlsx' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ServiceError);
    const serviceErr = caught as ServiceError;
    expect(serviceErr.status).toBe(400);
    expect(serviceErr.code).toBe('unsupported');
    expect(serviceErr.message.toLowerCase()).toContain('array of flat objects');
  });
});
