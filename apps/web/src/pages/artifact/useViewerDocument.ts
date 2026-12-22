import { useState, type Dispatch, type SetStateAction } from 'react';
import type { ArtifactView, FolderView, RenderDoc, VersionView } from '../../lib/api';
import type { RefreshFreshnessInput } from '../../lib/refresh';
import type { ViewerLoadError } from '../../lib/viewerLoad';
import type { ViewerRefs } from './viewerRefs';

/**
 * State painted by one descriptor read: the artifact metadata, the exact version, the
 * exact-version sandbox document and file names, the version list, refresh schedule, folders,
 * and the terminal error.
 *
 * The loader is the only writer for the fields a descriptor owns. UI state (dialogs, drawers,
 * selection) stays in the page so this hook never becomes a grab bag.
 */
export interface ViewerDocumentState {
  artifact: ArtifactView | null;
  setArtifact: Dispatch<SetStateAction<ArtifactView | null>>;
  version: VersionView | null;
  setVersion: Dispatch<SetStateAction<VersionView | null>>;
  viewerDoc: RenderDoc | null;
  setViewerDoc: Dispatch<SetStateAction<RenderDoc | null>>;
  viewerFiles: string[];
  setViewerFiles: Dispatch<SetStateAction<string[]>>;
  refreshSchedule: RefreshFreshnessInput | null;
  setRefreshSchedule: Dispatch<SetStateAction<RefreshFreshnessInput | null>>;
  folders: FolderView[];
  setFolders: Dispatch<SetStateAction<FolderView[]>>;
  error: ViewerLoadError | null;
  setError: Dispatch<SetStateAction<ViewerLoadError | null>>;
}

export function useViewerDocument(refs: ViewerRefs): ViewerDocumentState {
  const [artifact, setArtifact] = useState<ArtifactView | null>(null);
  const [version, setVersion] = useState<VersionView | null>(null);
  const [viewerDoc, setViewerDoc] = useState<RenderDoc | null>(null);
  const [viewerFiles, setViewerFiles] = useState<string[]>([]);
  const [refreshSchedule, setRefreshSchedule] = useState<RefreshFreshnessInput | null>(null);
  const [folders, setFolders] = useState<FolderView[]>([]);
  const [error, setError] = useState<ViewerLoadError | null>(null);
  // Late replies judge the draft against the version that is actually on screen.
  refs.versionRef.current = version;
  return {
    artifact,
    setArtifact,
    version,
    setVersion,
    viewerDoc,
    setViewerDoc,
    viewerFiles,
    setViewerFiles,
    refreshSchedule,
    setRefreshSchedule,
    folders,
    setFolders,
    error,
    setError,
  };
}
