import { useState, type Dispatch, type SetStateAction } from 'react';
import { api, type ArtifactView, type VersionView } from '../../lib/api';

/**
 * Version history and the live-version badge.
 *
 * The descriptor loader replaces the list for the version it painted; a board autosave prepends
 * the version it just committed without waiting for a refetch. Keeping both helpers here makes
 * the "did the server merge more than one version" rules testable without a browser.
 */
export interface ArtifactHistoryState {
  versions: VersionView[];
  setVersions: Dispatch<SetStateAction<VersionView[]>>;
  liveVersion: number | null;
  setLiveVersion: Dispatch<SetStateAction<number | null>>;
}

export function useArtifactHistory(): ArtifactHistoryState {
  const [versions, setVersions] = useState<VersionView[]>([]);
  const [liveVersion, setLiveVersion] = useState<number | null>(null);
  return { versions, setVersions, liveVersion, setLiveVersion };
}

/**
 * Version history is for people with a role on the artifact. Anonymous public-link viewers may
 * only ever see the current version (AC-4), so their history request would be denied — and a
 * denial must never replace a page that loaded successfully.
 */
export async function loadVersionList(slug: string, view: ArtifactView): Promise<VersionView[]> {
  if (view.role === null) return [];
  try {
    const list = await api.versions(slug);
    return list.versions;
  } catch {
    return [];
  }
}

/**
 * The list with a just-saved board version added on top. The previous row supplies the metadata
 * shape; nothing is inserted twice and an empty list is left alone (a history read that has not
 * landed yet must not gain a synthetic first entry).
 */
export function insertSavedVersion(
  previous: VersionView[],
  saved: { version: number; change_note?: string | null; created_at?: number },
): VersionView[] {
  if (previous.some((entry) => entry.version === saved.version)) return previous;
  const base = previous[0];
  if (!base) return previous;
  return [
    {
      ...base,
      version: saved.version,
      change_note: saved.change_note ?? 'Board update',
      created_at: saved.created_at ?? Date.now(),
    },
    ...previous,
  ];
}
