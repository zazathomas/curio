import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { ExpiredVersionPage, type ExpiredVersionPageProps } from '../src/components/ExpiredVersionPage';
import { ApiError } from '../src/lib/api';
import { viewerLoadError } from '../src/lib/viewerLoad';

function renderPage(overrides: Partial<ExpiredVersionPageProps> = {}): string {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(ExpiredVersionPage, {
        slug: 'weekly-notes',
        detail: { requestedVersion: 1, currentVersion: 7, retentionLimit: 5 },
        authenticated: true,
        ...overrides,
      }),
    ),
  );
}

function prunedError(payload: Record<string, unknown>, code = 'version_pruned'): ApiError {
  return new ApiError(404, code, 'Version removed.', { error: code, ...payload });
}

describe('ExpiredVersionPage', () => {
  it('explains the retention window and links to the live artifact, history, and library', () => {
    const html = renderPage();

    expect(html).toContain('data-testid="expired-version-page"');
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Expired version"');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('Version 1 is no longer available');
    expect(html).toContain(
      'Curio keeps the 5 most recent versions of this artifact. Version 1 has been removed. The current version is v7.',
    );
    expect(html).toContain('href="/a/weekly-notes"');
    expect(html).toContain('Open v7');
    expect(html).toContain('href="/a/weekly-notes/history"');
    expect(html).toContain('Version history');
    expect(html).toContain('href="/"');
    expect(html).toContain('Library');
    expect(html).not.toContain('curio-error-page');
  });

  it('uses the singular retention wording when the limit is one', () => {
    const html = renderPage({
      detail: { requestedVersion: 3, currentVersion: 4, retentionLimit: 1 },
    });

    expect(html).toContain('Version 3 is no longer available');
    expect(html).toContain(
      'Curio keeps only the most recent version of this artifact. Version 3 has been removed. The current version is v4.',
    );
    expect(html).not.toContain('1 most recent versions');
    expect(html).toContain('Open v4');
  });

  it('hides the version history link for signed-out visitors', () => {
    const html = renderPage({ authenticated: false });

    expect(html).not.toContain('Version history');
    expect(html).not.toContain('/history');
    expect(html).toContain('Open v7');
    expect(html).toContain('href="/"');
  });

  it('encodes the slug in the live and history links', () => {
    const slug = 'team/road map café';
    const encoded = encodeURIComponent(slug);
    const html = renderPage({ slug });

    expect(html).toContain(`href="/a/${encoded}"`);
    expect(html).toContain(`href="/a/${encoded}/history"`);
  });

  it('carries only a fully validated version_pruned detail into the load error state', () => {
    const detail = viewerLoadError(
      prunedError({ requested_version: 1, current_version: 7, retention_limit: 5 }),
    );
    expect(detail).toEqual({
      status: 404,
      message: 'Version removed.',
      expiredVersion: { requestedVersion: 1, currentVersion: 7, retentionLimit: 5 },
    });
  });

  it('falls back to the generic error state for malformed version_pruned payloads', () => {
    const malformed = [
      { error: 'version_pruned' },
      { requested_version: 1, current_version: 7 },
      { requested_version: 1, retention_limit: 5 },
      { current_version: 7, retention_limit: 5 },
      { requested_version: '1', current_version: 7, retention_limit: 5 },
      { requested_version: 0, current_version: 7, retention_limit: 5 },
      { requested_version: -1, current_version: 7, retention_limit: 5 },
      { requested_version: 1.5, current_version: 7, retention_limit: 5 },
      { requested_version: null, current_version: 7, retention_limit: 5 },
      { requested_version: 1, current_version: 7, retention_limit: 5.5 },
    ];

    for (const payload of malformed) {
      const result = viewerLoadError(prunedError(payload));
      expect(result, JSON.stringify(payload)).toEqual({
        status: 404,
        message: 'Version removed.',
      });
    }
  });

  it('ignores other API errors and non-API failures like the existing load error path', () => {
    const otherCode = viewerLoadError(
      prunedError({ requested_version: 1, current_version: 7, retention_limit: 5 }, 'not_found'),
    );
    expect(otherCode).toEqual({ status: 404, message: 'Version removed.' });
    expect(otherCode.expiredVersion).toBeUndefined();

    expect(viewerLoadError(new Error('network down'))).toEqual({
      status: 500,
      message: 'Could not load this artifact.',
    });
  });
});
