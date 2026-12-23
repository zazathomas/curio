import { describe, expect, it } from 'vitest';
import { versionAuthorLabel } from '../src/pages/HistoryPage';

const base = {
  version: 1,
  author_id: 'user-12345678',
  author_email: 'owner@example.com',
  client: 'web',
  change_note: null,
};

describe('versionAuthorLabel', () => {
  it('shows You for the signed-in author and their email for everyone else', () => {
    expect(versionAuthorLabel(base, 'OWNER@example.com ')).toBe('You');
    expect(versionAuthorLabel(base, 'reviewer@example.com')).toBe('owner@example.com');
  });

  it('shows Automatic for system snapshots, never the first eight id characters', () => {
    expect(versionAuthorLabel({ ...base, client: 'refresh-scheduler' }, 'owner@example.com')).toBe('Automatic');
    expect(versionAuthorLabel({ ...base, client: 'collab', author_id: null, author_email: null }, 'owner@example.com')).toBe('Automatic');
    expect(versionAuthorLabel({ ...base, author_email: null }, 'owner@example.com')).toBe('—');
  });
});
