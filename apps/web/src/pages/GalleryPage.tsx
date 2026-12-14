import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCoverPress } from '../lib/touch';
import { CurioSelect } from '../components/CurioSelect';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Check,
  ChevronRight,
  Download,
  Folder,
  FolderInput,
  GripVertical,
  LayoutGrid,
  Search,
  Table2,
  Trash2,
} from 'lucide-react';
import { api, ApiError, type ArtifactSummary, type FolderView, type MeResponse } from '../lib/api';
import { ARTIFACT_DRAG_MIME, FolderTree, type ActiveDrag } from '../components/FolderTree';
import { EmptyState } from '../components/EmptyState';
import { ArtifactArtwork } from '../components/LibraryArtwork';
import { useMediaQuery, useNavRailExtras, LG_QUERY } from '../components/Layout';
import { HorizontalScrollContainer } from '../components/ScrollArea';
import { SkeletonCard, SkeletonRow } from '../components/Skeleton';
import { useToast } from '../components/ToastProvider';
import { useAnnounce } from '../components/LiveAnnouncer';
import { preloadArtifactPage } from '../App';
import './library.css';

const GettingStarted = lazy(() => import('../components/GettingStarted.tsx'));

const LazyNewArtifactModal = lazy(() =>
  import('../components/NewArtifactModal').then((m) => ({ default: m.NewArtifactModal })),
);
const LazySaveAsTemplateDialog = lazy(() =>
  import('../components/SaveAsTemplateDialog').then((m) => ({ default: m.SaveAsTemplateDialog })),
);

export interface PageProps {
  me: MeResponse | null;
  baseUrl?: string | undefined;
}

export type Scope = 'mine' | 'shared' | 'public' | 'session' | 'folder' | 'templates';
type GalleryView = 'grid' | 'table';
type SortColumn = 'title' | 'type' | 'owner' | 'role' | 'version' | 'updated';
type SortDirection = 'asc' | 'desc';

const GALLERY_VIEW_KEY = 'curio:gallery-view';

/** Sentinel option value for the "Move to folder…" selects: unfile back to the library root. */
const ROOT_FOLDER_VALUE = '__root__';

const TYPE_LABELS: Record<string, string> = {
  'text/html': 'HTML',
  'application/vnd.curio.react': 'React',
  'text/markdown': 'Markdown',
  'image/svg+xml': 'SVG',
  'application/vnd.curio.mermaid': 'Mermaid',
  'application/vnd.curio.code': 'Code',
  'text/csv': 'CSV',
  'application/json': 'JSON',
  'text/plain': 'Text',
  'application/vnd.curio.slides': 'Slides',
  'application/vnd.excalidraw+json': 'Excalidraw',
  'application/vnd.curio.board+json': 'Board',
};

const SORT_COLUMNS: { id: SortColumn; label: string }[] = [
  { id: 'title', label: 'Title' },
  { id: 'type', label: 'Type' },
  { id: 'owner', label: 'Owner' },
  { id: 'role', label: 'Role' },
  { id: 'version', label: 'Version' },
  { id: 'updated', label: 'Updated' },
];

/** Roles that may edit tags for the bulk "Add tag" action. */
const TAG_EDIT_ROLES = new Set(['owner', 'co_owner', 'editor', 'contributor']);

function readGalleryView(): GalleryView {
  try {
    return window.localStorage.getItem(GALLERY_VIEW_KEY) === 'table' ? 'table' : 'grid';
  } catch {
    return 'grid';
  }
}

function writeGalleryView(view: GalleryView): void {
  try {
    window.localStorage.setItem(GALLERY_VIEW_KEY, view);
  } catch {
    /* Storage unavailable: the toggle still works for this page load. */
  }
}

/** Compact relative timestamp for gallery cards and table rows. */
function formatRelative(ms: number): string {
  const diff = Date.now() - ms;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

function compareItems(a: ArtifactSummary, b: ArtifactSummary, column: SortColumn): number {
  switch (column) {
    case 'title':
      return a.title.localeCompare(b.title);
    case 'type':
      return (TYPE_LABELS[a.type] ?? a.type).localeCompare(TYPE_LABELS[b.type] ?? b.type);
    case 'owner':
      return (a.owner_email ?? '').localeCompare(b.owner_email ?? '');
    case 'role':
      return (a.role ?? '').localeCompare(b.role ?? '');
    case 'version':
      return a.current_version - b.current_version;
    case 'updated':
      return a.updated_at - b.updated_at;
  }
}

/* ------------------------------------------------------------------ */
/* Empty-state copy per scope                                          */
/* ------------------------------------------------------------------ */

export type EmptyStateActionKind = 'create-first-artifact' | 'new-artifact';
export type EmptyStateSecondaryKind = 'clear-filters' | 'view-owned';

export interface EmptyStateCopy {
  title: string;
  description: string;
  /** Primary call to action, when the scope has one that makes sense. */
  action?: EmptyStateActionKind;
  /** Quieter control rendered under the copy. */
  secondary?: EmptyStateSecondaryKind;
  /** Collapsible quick-copy snippet; only the owner onboarding state carries it. */
  snippet?: { summary: string; code: string };
}

export const EMPTY_STATE_ACTION_LABELS: Record<EmptyStateActionKind, string> = {
  'create-first-artifact': 'Create your first artifact',
  'new-artifact': 'New artifact',
};

/**
 * Pure copy selector for the gallery's empty state. Active filters take precedence over the
 * scope (a filtered folder is "no matches", not "empty folder"); otherwise each scope explains
 * what will show up there. Only "Owned" gets the owner-centric onboarding (publish CTA + MCP
 * snippet) because "Publish your first artifact" is the wrong advice on "Shared with me".
 */
export function emptyStateForScope(scope: Scope, filtersActive: boolean): EmptyStateCopy {
  if (filtersActive) {
    return {
      title: 'No matches for these filters',
      description: 'Try a different search, type, or tag — or clear the filters to see everything again.',
      secondary: 'clear-filters',
    };
  }
  switch (scope) {
    case 'mine':
      return {
        title: 'Nothing published yet',
        description: 'Publish your first artifact from an agent, or create one right here in the browser.',
        action: 'create-first-artifact',
        snippet: { summary: 'Connect an MCP agent', code: 'npx -y curio-mcp' },
      };
    case 'shared':
      return {
        title: 'Nothing shared with you yet',
        description: 'Artifacts and folders teammates share with you will appear here.',
        secondary: 'view-owned',
      };
    case 'session':
      return {
        title: 'Nothing in this session yet',
        description: 'Artifacts created or updated during your current session will appear here.',
        action: 'new-artifact',
        secondary: 'view-owned',
      };
    case 'public':
      return {
        title: 'No public artifacts yet',
        description: 'Artifacts published with a public link will appear here.',
      };
    case 'templates':
      return {
        title: 'No templates yet',
        description: 'Save any artifact as a template to share reusable starting points with your workspace.',
      };
    case 'folder':
      return {
        title: 'This folder is empty',
        description: 'Drag artifacts here or use the Move to folder menu to add items to this folder.',
      };
  }
}

/** Gallery: tabs, folders, grid/table views, bulk actions, starring, and tags (WEB-1, AC-7, UI-UX U4). */
export function GalleryPage({ me, baseUrl }: PageProps) {
  const guideKey = `curio:setup:${me?.user?.id}`;
  const [guideOpen, setGuideOpen] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem(guideKey);
      return saved === null ? null : saved === 'open';
    } catch { return null; }
  });
  const [ownedLoaded, setOwnedLoaded] = useState(false);
  const guideToggle = useRef<HTMLButtonElement>(null);
  const toggleGuide = useCallback((open: boolean) => {
    setGuideOpen(open);
    try { localStorage.setItem(guideKey, open ? 'open' : 'closed'); } catch { /* In-memory only. */ }
  }, [guideKey]);
  /* UI-UX U3: the scope is URL-addressable so the command palette and deep links
     can land directly on a tab (/?scope=mine, /?scope=shared, ...). Folders use
     ?folder=<id>. Both derive from the URL; tabs and folder clicks rewrite it. */
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const announce = useAnnounce();
  const scopeParam = searchParams.get('scope');
  const folderIdParam = searchParams.get('folder');
  const scope: Scope =
    folderIdParam !== null
      ? 'folder'
      : scopeParam === 'shared' || scopeParam === 'public' || scopeParam === 'session' || scopeParam === 'templates'
        ? scopeParam
        : 'mine';
  const selectedFolder = folderIdParam;
  const setScope = useCallback(
    (next: Scope) => {
      setSearchParams(next === 'mine' ? {} : { scope: next }, { replace: true });
    },
    [setSearchParams],
  );
  const openFolder = useCallback(
    (folderId: string | null) => {
      setSearchParams(folderId ? { folder: folderId } : {}, { replace: true });
    },
    [setSearchParams],
  );
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [tag, setTag] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [debouncedTag, setDebouncedTag] = useState('');
  const [starredOnly, setStarredOnly] = useState(false);
  const [reviewFilter, setReviewFilter] = useState(false);
  const reviewableScope = scope !== 'public' && scope !== 'templates';
  const needsReview = reviewableScope && reviewFilter;
  const [items, setItems] = useState<ArtifactSummary[]>([]);
  const [folders, setFolders] = useState<FolderView[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [grantEmail, setGrantEmail] = useState('');
  const [grantRole, setGrantRole] = useState('viewer');
  const [cursor, setCursor] = useState<string | null>(null);
  const [sharingChanged, setSharingChanged] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [templateSource, setTemplateSource] = useState<ArtifactSummary | null>(null);
  const [publicAllowed, setPublicAllowed] = useState(false);
  /* Row menu → Delete: soft delete by default, optional permanent delete (CM-8 legal hold gates it). */
  const [pendingDeleteArtifact, setPendingDeleteArtifact] = useState<ArtifactSummary | null>(null);
  const [deletePermanent, setDeletePermanent] = useState(false);
  const [deletingArtifact, setDeletingArtifact] = useState(false);
  const loadSeqRef = useRef(0);

  /* UI-UX U4: persisted grid/table view toggle. */
  const [view, setView] = useState<GalleryView>(() => readGalleryView());
  const switchView = useCallback((next: GalleryView) => {
    writeGalleryView(next);
    setView(next);
    setSelectedSlugs(new Set());
  }, []);

  /* UI-UX U4: table sorting + multi-select bulk actions. */
  const [sort, setSort] = useState<{ column: SortColumn; direction: SortDirection }>({
    column: 'updated',
    direction: 'desc',
  });
  const [selectedSlugs, setSelectedSlugs] = useState<Set<string>>(new Set());
  const [bulkTagDraft, setBulkTagDraft] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [activeDrag, setActiveDrag] = useState<ActiveDrag>(null);
  const isLg = useMediaQuery(LG_QUERY);
  const navRailExtras = useNavRailExtras();
  const [foldersOpen, setFoldersOpen] = useState(false);

  const filtersActive = Boolean(query.trim() || type || tag.trim() || starredOnly || needsReview);

  const clearFilters = (): void => {
    setQuery('');
    setType('');
    setTag('');
    setStarredOnly(false);
    setReviewFilter(false);
  };

  useEffect(() => {
    if (!query.trim()) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(query), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!tag.trim()) {
      setDebouncedTag('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedTag(tag), 200);
    return () => window.clearTimeout(timer);
  }, [tag]);

  useEffect(() => {
    if (!me?.user?.is_operator) {
      setPublicAllowed(false);
      return;
    }
    // The public tab is only offered when operator policy enables public links.
    api
      .policies()
      .then((result) => setPublicAllowed(Boolean((result.policy as Record<string, unknown>).POLICY_PUBLIC_LINKS)))
      .catch(() => setPublicAllowed(false));
  }, [me?.user?.is_operator]);

  const loadFolders = useCallback(async () => {
    if (!me?.authenticated) return;
    try {
      const result = await api.folders();
      setFolders(result.folders);
    } catch {
      setFolders([]);
    }
  }, [me?.authenticated]);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  const load = useCallback(
    async (nextCursor: string | null = null, append = false, limit = 20) => {
      if (!me?.authenticated) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const filters = {
          scope,
          ...(debouncedQuery.trim() ? { query: debouncedQuery.trim() } : {}),
          ...(type ? { type } : {}),
          ...(debouncedTag.trim() ? { tag: debouncedTag.trim().toLowerCase() } : {}),
          ...(starredOnly ? { starred: true } : {}),
          ...(needsReview ? { needs_review: true } : {}),
          ...(scope === 'folder' && selectedFolder ? { folder_id: selectedFolder } : {}),
        };
        // A background reconciliation must not discard pages the reader already loaded.
        const rows: ArtifactSummary[] = [];
        let cursor = nextCursor;
        do {
          const result = await api.listArtifacts({ ...filters, limit: Math.min(100, limit - rows.length), cursor });
          if (loadSeqRef.current !== seq) return;
          rows.push(...result.artifacts);
          cursor = result.next_cursor;
          if (!result.artifacts.length) break;
        } while (cursor && rows.length < limit);
        setItems((current) => (append ? [...current, ...rows] : rows));
        setCursor(cursor);
        if (scope === 'mine' && !debouncedQuery.trim() && !debouncedTag.trim() && !type && !starredOnly && !needsReview && !append) {
          setOwnedLoaded(true);
          setGuideOpen((current) => current ?? (rows.length === 0));
        }
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        if (err instanceof ApiError && err.status === 403) setError('You do not have access to this view.');
        else setError('Could not load artifacts.');
      } finally {
        if (loadSeqRef.current === seq) setLoading(false);
      }
    },
    [me, scope, debouncedQuery, type, debouncedTag, starredOnly, needsReview, selectedFolder],
  );

  useEffect(() => {
    setItems([]);
    setCursor(null);
    setOwnedLoaded(false);
    void load(null, false);
  }, [load]);

  // A user stream carries invalidations only. Re-run the current authorized query,
  // including filters, rather than inserting an unverified row into the gallery.
  const library = useRef({ scope, load, loadFolders, count: items.length });
  library.current = { scope, load, loadFolders, count: items.length };
  useEffect(() => {
    if (scope === 'shared') setSharingChanged(false);
  }, [scope]);
  useEffect(() => {
    if (!me?.authenticated) return;
    const source = new EventSource('/api/v1/inbox/library-events');
    let timer: number | undefined;
    const reconcile = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const current = library.current;
        if (current.scope !== 'shared' && current.scope !== 'folder') return;
        void current.load(null, false, Math.max(20, current.count));
        void current.loadFolders();
      }, 80);
    };
    const changed = () => {
      if (library.current.scope !== 'shared') setSharingChanged(true);
      if (library.current.scope !== 'shared' && library.current.scope !== 'folder') void library.current.loadFolders();
      reconcile();
    };
    source.addEventListener('ready', reconcile);
    source.addEventListener('library_changed', changed);
    window.addEventListener('focus', reconcile);
    const fallback = window.setInterval(() => {
      if (!document.hidden && source.readyState !== EventSource.OPEN) reconcile();
    }, 15_000);
    return () => {
      source.close();
      window.clearTimeout(timer);
      window.clearInterval(fallback);
      window.removeEventListener('focus', reconcile);
    };
  }, [me?.authenticated]);

  /* Drop selections that are no longer visible when the list changes. */
  useEffect(() => {
    setSelectedSlugs((current) => {
      if (current.size === 0) return current;
      const visible = new Set(items.map((item) => item.slug));
      const next = new Set([...current].filter((slug) => visible.has(slug)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  const knownTags = useMemo(() => {
    const tags = new Set<string>();
    for (const item of items) for (const value of item.tags ?? []) tags.add(value);
    return [...tags].sort();
  }, [items]);

  const selected = folders.find((folder) => folder.id === selectedFolder) ?? null;

  const folderPathById = useMemo(() => {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const paths = new Map<string, string>();
    for (const folder of folders) {
      const parts = [folder.name];
      let cursor = folder.parent_id;
      let guard = 0;
      while (cursor && guard < 32) {
        const parent = byId.get(cursor);
        if (!parent) break;
        parts.unshift(parent.name);
        cursor = parent.parent_id;
        guard += 1;
      }
      paths.set(folder.id, parts.join(' / '));
    }
    return paths;
  }, [folders]);

  /* Owned folders are the only legal move targets (the API rejects filing into a folder the
     caller does not own), labelled by full path and sorted so nested targets read in order. */
  const ownedFolderTargets = useMemo<FolderMoveTarget[]>(
    () =>
      folders
        .filter((folder) => folder.role === 'owner')
        .map((folder) => ({ id: folder.id, label: folderPathById.get(folder.id) ?? folder.name }))
        .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })),
    [folders, folderPathById],
  );

  const toggleStar = async (artifact: ArtifactSummary): Promise<void> => {
    setError(null);
    try {
      await api.star(artifact.slug, !artifact.starred);
      setItems((current) => {
        if (starredOnly && artifact.starred) return current.filter((item) => item.slug !== artifact.slug);
        return current.map((item) => (item.slug === artifact.slug ? { ...item, starred: !item.starred } : item));
      });
    } catch {
      setError('Could not update the star.');
    }
  };

  const createFolder = async (parentId: string | null = null, explicitName?: string): Promise<void> => {
    const name = (explicitName ?? newFolderName).trim();
    if (!name) return;
    setError(null);
    try {
      const result = await api.createFolder({ name, ...(parentId ? { parent_id: parentId } : {}) });
      if (explicitName === undefined) setNewFolderName('');
      await loadFolders();
      openFolder(result.folder.id);
      setNotice(`Folder "${result.folder.name}" created.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the folder.');
    }
  };

  const dropArtifactToFolder = async (slug: string, folderId: string | null): Promise<void> => {
    const artifact = items.find((item) => item.slug === slug);
    const target = folderId ? folders.find((folder) => folder.id === folderId) : null;
    setError(null);
    try {
      await api.moveToFolder(slug, folderId);
      const label = artifact?.title ?? slug;
      const summary = target ? `Moved "${label}" to "${target.name}"` : `Moved "${label}" out of folder`;
      toast({ title: summary, tone: 'success' });
      announce(summary);
      await Promise.all([loadFolders(), load(null, false)]);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not move the artifact.';
      toast({ title: 'Move failed', description: message, tone: 'danger' });
      setError(message);
    }
  };

  const dropFolderToParent = async (folderId: string, parentId: string | null): Promise<void> => {
    const dragged = folders.find((folder) => folder.id === folderId);
    const target = parentId ? folders.find((folder) => folder.id === parentId) : null;
    if (dragged && dragged.parent_id === parentId) return;
    setError(null);
    try {
      await api.updateFolder(folderId, { parent_id: parentId });
      const label = dragged?.name ?? 'Folder';
      const summary = target ? `Moved "${label}" into "${target.name}"` : `Moved "${label}" to root`;
      toast({ title: summary, tone: 'success' });
      announce(summary);
      await loadFolders();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not move the folder.';
      toast({ title: 'Folder move failed', description: message, tone: 'danger' });
      setError(message);
    }
  };

  const grantFolder = async (): Promise<void> => {
    if (!selected) return;
    const email = grantEmail.trim();
    if (!email) return;
    setError(null);
    try {
      const result = await api.grantFolder(selected.id, [email], grantRole);
      setGrantEmail('');
      await loadFolders();
      setNotice(`Shared folder with ${email} as ${grantRole} (${result.results[0]?.status ?? 'granted'}).`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not share the folder.');
    }
  };

  const revokeFolderGrant = async (folderId: string, principal: string): Promise<void> => {
    setError(null);
    try {
      await api.revokeFolder(folderId, [principal]);
      await loadFolders();
      const summary = `Revoked folder access for ${principal}.`;
      toast({ title: summary, tone: 'info' });
      announce(summary);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not revoke folder access.';
      toast({ title: 'Revoke failed', description: message, tone: 'danger' });
      setError(message);
    }
  };

  const renameFolder = async (folderId: string, name: string): Promise<void> => {
    setError(null);
    try {
      const result = await api.updateFolder(folderId, { name });
      await loadFolders();
      const summary = `Renamed folder to "${result.folder.name}".`;
      toast({ title: summary, tone: 'success' });
      announce(summary);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not rename the folder.';
      toast({ title: 'Rename failed', description: message, tone: 'danger' });
      setError(message);
    }
  };

  const deleteFolder = async (folderId: string): Promise<void> => {
    // Captured up front: after the delete, `openFolder(null)` rewrites the URL and the scope
    // effect issues its own `scope='mine'` load. Calling `load` here would still be bound to the
    // deleted folder id and fire a stale GET that 404s.
    const wasViewingDeleted = selectedFolder === folderId;
    setError(null);
    try {
      const result = await api.deleteFolder(folderId);
      if (wasViewingDeleted) {
        openFolder(null);
        await loadFolders();
      } else {
        await Promise.all([loadFolders(), load(null, false)]);
      }
      const summary = `Folder deleted; ${result.unfiled_artifacts} artifact(s) moved back to the library.`;
      toast({ title: summary, tone: 'info' });
      announce(summary);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not delete the folder.';
      toast({ title: 'Delete failed', description: message, tone: 'danger' });
      setError(message);
    }
  };

  const fileSelected = async (slug: string | null): Promise<void> => {
    if (!slug) return;
    setError(null);
    try {
      await api.moveToFolder(slug, selected ? selected.id : null);
      setNotice(selected ? 'Artifact filed into the folder.' : 'Artifact moved out of the folder.');
      await load(null, false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not file the artifact.');
    }
  };

  /* UI-UX U4: bulk move to folder, in parallel, for the selected owned artifacts.
     `null` is the "No folder (root)" choice and unfiles every selected artifact. */
  const bulkMoveToFolder = async (folderId: string | null): Promise<void> => {
    const targets = items.filter((item) => selectedSlugs.has(item.slug) && item.role === 'owner');
    if (targets.length === 0) return;
    const folder = folderId ? folders.find((candidate) => candidate.id === folderId) : null;
    if (folderId && !folder) return;
    setBulkBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((item) => api.moveToFolder(item.slug, folderId)),
      );
      const moved = results.filter((result) => result.status === 'fulfilled').length;
      const failed = results.length - moved;
      const destination = folder ? `"${folder.name}"` : 'library root';
      const summary = `Moved ${moved} artifact${moved === 1 ? '' : 's'} to ${destination}${failed > 0 ? ` (${failed} failed)` : ''}`;
      toast({
        title: summary,
        tone: failed > 0 ? 'warning' : 'success',
        ...(failed > 0 ? { description: 'Some artifacts could not be filed.' } : {}),
      });
      announce(summary);
      setSelectedSlugs(new Set());
      await Promise.all([loadFolders(), load(null, false)]);
    } finally {
      setBulkBusy(false);
    }
  };

  /* UI-UX U4: merge a tag onto every selected editable artifact. */
  const bulkAddTag = async (): Promise<void> => {
    const value = bulkTagDraft.trim().toLowerCase();
    if (!value) return;
    const targets = items.filter(
      (item) => selectedSlugs.has(item.slug) && TAG_EDIT_ROLES.has(item.role ?? ''),
    );
    if (targets.length === 0) return;
    setBulkBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((item) => api.setTags(item.slug, [...new Set([...(item.tags ?? []), value])])),
      );
      const tagged = results.filter((result) => result.status === 'fulfilled').length;
      const failed = results.length - tagged;
      const summary = `Tagged ${tagged} artifact${tagged === 1 ? '' : 's'} with #${value}${failed > 0 ? ` (${failed} failed)` : ''}`;
      toast({ title: summary, tone: failed > 0 ? 'warning' : 'success' });
      announce(summary);
      setBulkTagDraft('');
      setSelectedSlugs(new Set());
      await load(null, false);
    } finally {
      setBulkBusy(false);
    }
  };

  const duplicate = async (slug: string): Promise<void> => {
    try {
      const result = await api.duplicateArtifact(slug);
      toast({ title: 'Artifact duplicated', tone: 'success' });
      navigate(`/a/${result.slug}`);
    } catch (err) {
      toast({
        title: 'Could not duplicate',
        description: err instanceof ApiError ? err.message : 'Duplicate failed.',
        tone: 'danger',
      });
    }
  };

  /* Row menu → Delete opens the Radix confirm dialog; the legal-hold state disables the item
     at the source, and the dialog re-checks nothing else because the API enforces it too. */
  const requestDeleteArtifact = (artifact: ArtifactSummary): void => {
    setDeletePermanent(false);
    setPendingDeleteArtifact(artifact);
  };

  const confirmDeleteArtifact = async (): Promise<void> => {
    const target = pendingDeleteArtifact;
    if (!target || deletingArtifact) return;
    setDeletingArtifact(true);
    try {
      await api.deleteArtifact(target.slug, { permanent: deletePermanent });
      const summary = `${deletePermanent ? 'Permanently deleted' : 'Deleted'} "${target.title}".`;
      toast({ title: summary, tone: 'info' });
      announce(summary);
      setPendingDeleteArtifact(null);
      setDeletePermanent(false);
      setSelectedSlugs((current) => {
        if (!current.has(target.slug)) return current;
        const next = new Set(current);
        next.delete(target.slug);
        return next;
      });
      await Promise.all([loadFolders(), load(null, false)]);
    } catch (err) {
      toast({
        title: 'Could not delete artifact',
        description: err instanceof ApiError ? err.message : 'Delete failed.',
        tone: 'danger',
      });
    } finally {
      setDeletingArtifact(false);
    }
  };

  const sortedItems = useMemo(
    () =>
      view === 'table'
        ? [...items].sort((a, b) =>
            sort.direction === 'asc' ? compareItems(a, b, sort.column) : -compareItems(a, b, sort.column),
          )
        : items,
    [items, view, sort.column, sort.direction],
  );

  if (!me?.authenticated) {
    return (
      <div className="mx-auto max-w-lg border border-[var(--color-line)] bg-[var(--color-surface)] p-8 text-center">
        <h1 className="font-mono text-lg text-[var(--color-ink)]">Sign in to see your artifacts</h1>
        <p className="mt-2 text-sm text-[var(--color-muted)]">
          Curio artifacts are private until shared. Ask a teammate for an invite or sign in with a magic link.
        </p>
        <Link to="/auth/signin" className="mt-4 inline-block border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]">
          Sign in
        </Link>
      </div>
    );
  }

  const showSetup = scope === 'mine' && !filtersActive && ownedLoaded;
  const selectedFolderPath =
    scope === 'folder' && selected ? folderPathById.get(selected.id) ?? selected.name : null;
  const tabs: { id: Scope; label: string }[] = [
    { id: 'mine', label: 'Owned' },
    { id: 'shared', label: 'Shared with me' },
    ...(publicAllowed ? [{ id: 'public' as Scope, label: 'Public' }] : []),
    // M27: organization templates discoverable by every signed-in caller.
    ...(me?.authenticated ? [{ id: 'templates' as Scope, label: 'Templates' }] : []),
    { id: 'session', label: 'This session' },
  ];

  /* One folder tree: portaled into the shell rail on desktop, inside the left drawer below lg.
     Opening a folder from either closes the small-screen drawer before the scope changes. */
  const folderNavigation = (
    <FolderTree
      folders={folders}
      selectedFolder={selectedFolder}
      onOpenFolder={(folderId) => {
        setFoldersOpen(false);
        openFolder(folderId);
      }}
      newFolderName={newFolderName}
      onNewFolderName={setNewFolderName}
      onCreateFolder={(parentId, name) => createFolder(parentId ?? null, name)}
      selected={selected}
      grantEmail={grantEmail}
      onGrantEmail={setGrantEmail}
      grantRole={grantRole}
      onGrantRole={setGrantRole}
      onGrantFolder={() => void grantFolder()}
      onRevokeFolderGrant={(folderId, principal) => revokeFolderGrant(folderId, principal)}
      onRenameFolder={(folderId, name) => renameFolder(folderId, name)}
      onDeleteFolder={(folderId) => deleteFolder(folderId)}
      activeDrag={activeDrag}
      onDragChange={setActiveDrag}
      onDropArtifact={(slug, folderId) => dropArtifactToFolder(slug, folderId)}
      onDropFolder={(folderId, parentId) => dropFolderToParent(folderId, parentId)}
    />
  );

  return (
    <div className="library-page space-y-4" data-testid="library-page">
      {isLg && navRailExtras.target
        ? createPortal(
            <div data-testid="library-rail-folders" className="min-w-0">
              {folderNavigation}
            </div>,
            navRailExtras.target,
          )
        : null}

      <nav
        aria-label="Breadcrumb"
        data-testid="library-breadcrumb"
        className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
      >
        <Link to="/" className="hover:text-[var(--color-accent)] hover:underline">
          Library
        </Link>
        <span aria-hidden="true">/</span>
        {selectedFolderPath ? (
          <span aria-current="page" className="min-w-0 truncate text-[var(--color-ink)]">
            {selectedFolderPath}
          </span>
        ) : (
          <span aria-current="page" className="text-[var(--color-ink)]">{tabs.find((tab) => tab.id === scope)?.label ?? 'Folders'}</span>
        )}
      </nav>

      <div className="library-heading flex flex-wrap items-end gap-3">
        <h1 className="text-[34px] leading-none text-[var(--color-ink)]">Artifacts</h1>
        <div className="ml-auto flex min-w-0 flex-1 items-center gap-2 sm:flex-none">
          <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-muted)]"
              aria-hidden="true"
            />
            <label className="sr-only" htmlFor="gallery-search">
              Search artifacts
            </label>
            <input
              id="gallery-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search title or content"
              className="h-10 w-full border border-[var(--color-line)] bg-[var(--color-surface)] pl-9 pr-3 text-sm text-[var(--color-ink)]"
            />
          </div>
          <button
            type="button"
            onClick={() => setCreating(true)}
            data-testid="library-create"
            className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3.5 text-sm font-medium text-[var(--color-on-primary)] hover:bg-[var(--color-primary-strong)]"
          >
            New artifact
          </button>
        </div>
      </div>

      {showSetup ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="inline-flex min-h-[36px] items-center border border-[var(--color-line)] bg-[var(--color-surface)] px-3 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
            ref={guideToggle}
            aria-expanded={Boolean(guideOpen)}
            onClick={() => toggleGuide(!guideOpen)}
          >
            {guideOpen ? 'Hide guide' : 'Getting started'}
          </button>
        </div>
      ) : null}

      {sharingChanged && scope !== 'shared' ? (
        <p role="status" className="text-sm">Sharing changed.{' '}
          <button type="button" className="underline" onClick={() => { clearFilters(); setScope('shared'); }}>View shared artifacts</button>
        </p>
      ) : null}

      <section className="min-w-0" aria-label="Artifacts">
        <ScopeTabs
          tabs={tabs}
          active={scope}
          onSelect={setScope}
          folderLabel={selectedFolderPath}
          count={items.length}
          view={view}
          onView={switchView}
        />

        {showSetup && guideOpen && me.user ? (
          <Suspense fallback={<p role="status">Loading guide…</p>}>
            <GettingStarted
              user={me.user}
              baseUrl={baseUrl}
              items={items}
              refresh={load}
              dismiss={() => { toggleGuide(false); guideToggle.current?.focus(); }}
              remember={() => toggleGuide(true)}
            />
          </Suspense>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] py-2">
          <button
            type="button"
            className="inline-flex min-h-[36px] items-center gap-1.5 border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] lg:hidden"
            data-testid="library-folders-toggle"
            aria-haspopup="dialog"
            aria-expanded={foldersOpen}
            onClick={() => setFoldersOpen(true)}
          >
            <Folder className="h-3.5 w-3.5" aria-hidden="true" />
            Folders
          </button>
          <label className="sr-only" htmlFor="gallery-type">
            Filter by type
          </label>
          <CurioSelect
            id="gallery-type"
            aria-label="Filter by type"
            value={type}
            onChange={(val) => setType(val)}
            options={[
              { value: '', label: 'All types' },
              ...Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label })),
            ]}
            className="text-sm"
          />
          <label className="sr-only" htmlFor="gallery-tag">
            Filter by tag
          </label>
          <input
            id="gallery-tag"
            list="gallery-tag-options"
            value={tag}
            onChange={(event) => setTag(event.target.value)}
            placeholder="Tag"
            className="h-9 w-28 border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 text-sm"
          />
          <datalist id="gallery-tag-options">
            {knownTags.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
          <button
            type="button"
            aria-pressed={starredOnly}
            onClick={() => setStarredOnly((current) => !current)}
            className={`h-9 border px-2.5 text-sm ${
              starredOnly
                ? 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                : 'border-[var(--color-line)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)]'
            }`}
          >
            ★ Starred
          </button>
          {reviewableScope ? (
            <button type="button" aria-pressed={needsReview} onClick={() => setReviewFilter(!needsReview)}
              className="h-9 border border-[var(--color-line)] px-2.5 text-sm hover:bg-[var(--color-surface-hover)] aria-pressed:border-[var(--color-accent)] aria-pressed:bg-[var(--color-tint)] aria-pressed:text-[var(--color-accent)]">
              Needs review
            </button>
          ) : null}
          {filtersActive ? (
            <button
              type="button"
              onClick={clearFilters}
              className="h-9 border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        {error ? (
          <p className="p-4 text-sm text-[var(--color-danger)]" role="alert">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="p-4 text-sm text-[var(--color-success)]" role="status">
            {notice}
          </p>
        ) : null}

        {loading && items.length === 0 ? (
          <div className="py-4">
            {view === 'grid' ? (
              <div className="grid grid-cols-1 gap-[17px] md:grid-cols-2 xl:grid-cols-3">
                <SkeletonCard />
                <SkeletonCard />
                <SkeletonCard />
              </div>
            ) : (
              <div className="divide-y divide-[var(--color-line)]">
                <SkeletonRow />
                <SkeletonRow />
                <SkeletonRow />
                <SkeletonRow />
              </div>
            )}
          </div>
        ) : items.length === 0 && !loading ? (
          <div className="py-6">
            <ScopeEmptyState
              copy={emptyStateForScope(scope, filtersActive)}
              onNewArtifact={() => setCreating(true)}
              onClearFilters={clearFilters}
              onViewOwned={() => setScope('mine')}
            />
          </div>
        ) : view === 'grid' ? (
          <ul
            className="curio-gallery-grid grid grid-cols-1 gap-[17px] py-4 md:grid-cols-2 xl:grid-cols-3"
            data-testid="library-grid"
          >
            {sortedItems.map((artifact) => (
              <ArtifactCard
                key={artifact.slug}
                artifact={artifact}
                folderPath={artifact.folder_id ? folderPathById.get(artifact.folder_id) ?? null : null}
                onOpenFolder={openFolder}
                onToggleStar={() => void toggleStar(artifact)}
                onDuplicate={() => void duplicate(artifact.slug)}
                onSaveAsTemplate={() => setTemplateSource(artifact)}
                moveTargets={ownedFolderTargets}
                onMoveToFolder={(slug, folderId) => void dropArtifactToFolder(slug, folderId)}
                onDelete={requestDeleteArtifact}
                fileTarget={selected && scope !== 'folder' ? selected : null}
                onFile={() => void fileSelected(artifact.slug)}
                isDragging={activeDrag?.kind === 'artifact' && activeDrag.slug === artifact.slug}
                onDragStart={() => setActiveDrag({ kind: 'artifact', slug: artifact.slug, title: artifact.title })}
                onDragEnd={() => setActiveDrag(null)}
              />
            ))}
          </ul>
        ) : (
          <ArtifactTable
            items={sortedItems}
            folderPathById={folderPathById}
            onOpenFolder={openFolder}
            sort={sort}
            onSort={(column) =>
              setSort((current) =>
                current.column === column
                  ? { column, direction: current.direction === 'asc' ? 'desc' : 'asc' }
                  : { column, direction: 'asc' },
              )
            }
            selectedSlugs={selectedSlugs}
            onToggleSelect={(slug) =>
              setSelectedSlugs((current) => {
                const next = new Set(current);
                if (next.has(slug)) next.delete(slug);
                else next.add(slug);
                return next;
              })
            }
            onSelectAll={(selectAll) =>
              setSelectedSlugs(selectAll ? new Set(items.map((item) => item.slug)) : new Set())
            }
            onToggleStar={(artifact) => void toggleStar(artifact)}
            onDuplicate={(slug) => void duplicate(slug)}
            onSaveAsTemplate={(artifact) => setTemplateSource(artifact)}
            moveTargets={ownedFolderTargets}
            onMoveToFolder={(slug, folderId) => void dropArtifactToFolder(slug, folderId)}
            onDelete={requestDeleteArtifact}
            fileTarget={selected && scope !== 'folder' ? selected : null}
            onFile={(slug) => void fileSelected(slug)}
            activeDrag={activeDrag}
            onDragChange={setActiveDrag}
          />
        )}

        {selectedSlugs.size > 0 && view === 'table' ? (
          <BulkActionBar
            count={selectedSlugs.size}
            busy={bulkBusy}
            tagDraft={bulkTagDraft}
            onTagDraft={setBulkTagDraft}
            moveTargets={ownedFolderTargets}
            onMoveToFolder={(folderId) => void bulkMoveToFolder(folderId)}
            onAddTag={() => void bulkAddTag()}
            onClear={() => setSelectedSlugs(new Set())}
          />
        ) : null}

        <div className="flex items-center justify-between border-t border-[var(--color-line)] py-3 text-sm">
          <span className="text-[var(--color-muted)]">{loading ? 'Loading…' : `${items.length} shown`}</span>
          {cursor ? (
            <button
              type="button"
              onClick={() => void load(cursor, true)}
              className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 hover:bg-[var(--color-surface-hover)]"
            >
              Load more
            </button>
          ) : null}
        </div>
      </section>

      {!isLg ? (
        <Dialog.Root open={foldersOpen} onOpenChange={setFoldersOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
            <Dialog.Content
              className="curio-drawer-in-left safe-bottom curio-scrollbar fixed inset-y-0 left-0 z-50 flex w-[min(21rem,90vw)] flex-col overflow-y-auto border-r border-[var(--color-line)] bg-[var(--color-surface)] p-4 focus:outline-none"
              data-testid="library-folder-drawer"
              aria-describedby={undefined}
            >
              <div className="mb-3 flex items-center justify-between border-b border-[var(--color-line)] pb-2">
                <Dialog.Title className="text-base text-[var(--color-ink)]">Folders</Dialog.Title>
                <Dialog.Close
                  className="grid h-8 w-8 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
                  aria-label="Close folders"
                >
                  <span aria-hidden="true">✕</span>
                </Dialog.Close>
              </div>
              {folderNavigation}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      ) : null}

      {templateSource ? (
        <Suspense fallback={null}>
          <LazySaveAsTemplateDialog
            open={true}
            onOpenChange={(next) => {
              if (!next) setTemplateSource(null);
            }}
            slug={templateSource.slug}
            initialTitle={templateSource.title}
            onCreated={(result) => {
              toast({ title: `Saved "${result.title}" as a template.`, tone: 'success' });
              if (scope === 'templates') void load(null, false);
            }}
          />
        </Suspense>
      ) : null}

      {creating ? (
        <Suspense fallback={null}>
          <LazyNewArtifactModal
            onClose={() => setCreating(false)}
            onCreated={(slug) => {
              setCreating(false);
              void load(null, false);
              window.location.assign(`/a/${slug}`);
            }}
          />
        </Suspense>
      ) : null}

      <Dialog.Root
        open={pendingDeleteArtifact !== null}
        onOpenChange={(next) => {
          if (next || deletingArtifact) return;
          setPendingDeleteArtifact(null);
          setDeletePermanent(false);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            data-testid="gallery-delete-artifact-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Delete artifact
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
              Delete <span className="font-medium text-[var(--color-ink)]">&ldquo;{pendingDeleteArtifact?.title}&rdquo;</span>? By default it moves to the soft-delete grace window before permanent removal.
            </Dialog.Description>
            <label className="mt-4 flex cursor-pointer items-start gap-2 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2.5 text-xs">
              <input
                type="checkbox"
                checked={deletePermanent}
                onChange={(event) => setDeletePermanent(event.target.checked)}
                data-testid="gallery-delete-permanent-checkbox"
                className="mt-0.5"
              />
              <span>
                <span className="font-medium text-[var(--color-danger)]">Delete permanently right now</span>
                <span className="mt-0.5 block text-[var(--color-muted)]">
                  Skips the soft-delete grace window and immediately removes all versions and assets. Cannot be undone.
                </span>
              </span>
            </label>
            <div className="mt-5 flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={deletingArtifact}
                  data-testid="gallery-delete-artifact-cancel"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={deletingArtifact}
                onClick={() => void confirmDeleteArtifact()}
                data-testid="gallery-delete-artifact-confirm"
                className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {deletingArtifact ? 'Deleting…' : deletePermanent ? 'Delete permanently' : 'Delete artifact'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Scope tabs with roving tabindex (UI-UX U4)                          */
/* ------------------------------------------------------------------ */

function ScopeTabs({
  tabs,
  active,
  onSelect,
  folderLabel,
  count,
  view,
  onView,
}: {
  tabs: { id: Scope; label: string }[];
  active: Scope;
  onSelect: (scope: Scope) => void;
  folderLabel: string | null;
  count: number;
  view: GalleryView;
  onView: (view: GalleryView) => void;
}) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    tabRefs.current[next]?.focus();
    onSelect(tabs[next]!.id);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] py-2">
      <div role="tablist" aria-label="Artifact scopes" className="flex flex-wrap items-center gap-1">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            role="tab"
            aria-selected={active === tab.id}
            tabIndex={active === tab.id ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
            className={`rounded-[var(--radius-control)] px-3 py-1.5 text-sm ${
              active === tab.id
                ? 'bg-[var(--color-tint)] font-medium text-[var(--color-accent)]'
                : 'text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
            }`}
          >
            {tab.label}
          </button>
        ))}
        {folderLabel ? (
          <span className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-1 font-mono text-xs text-[var(--color-ink-soft)]">Folder: {folderLabel}</span>
        ) : null}
      </div>
      <div className="ml-auto flex items-center gap-2" role="group" aria-label="Gallery view">
        <span data-testid="library-count" className="font-mono text-[11px] tabular-nums text-[var(--color-muted)]">
          {count} shown
        </span>
        <button
          type="button"
          aria-pressed={view === 'grid'}
          aria-label="▦ Grid view"
          onClick={() => onView('grid')}
          className={`inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border px-2 py-1.5 text-sm ${
            view === 'grid'
              ? 'border-[var(--color-accent)] bg-[var(--color-tint)] font-medium text-[var(--color-accent)]'
              : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]'
          }`}
        >
          <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
          Grid view
        </button>
        <button
          type="button"
          aria-pressed={view === 'table'}
          aria-label="☰ Table view"
          onClick={() => onView('table')}
          className={`inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border px-2 py-1.5 text-sm ${
            view === 'table'
              ? 'border-[var(--color-accent)] bg-[var(--color-tint)] font-medium text-[var(--color-accent)]'
              : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]'
          }`}
        >
          <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
          Table view
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Scope-aware empty state                                             */
/* ------------------------------------------------------------------ */

function ScopeEmptyState({
  copy,
  onNewArtifact,
  onClearFilters,
  onViewOwned,
}: {
  copy: EmptyStateCopy;
  onNewArtifact: () => void;
  onClearFilters: () => void;
  onViewOwned: () => void;
}) {
  const secondary =
    copy.secondary === 'clear-filters' ? (
      <button
        type="button"
        onClick={onClearFilters}
        className="border border-[var(--color-line)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-hover)]"
      >
        Clear filters
      </button>
    ) : copy.secondary === 'view-owned' ? (
      <button
        type="button"
        onClick={onViewOwned}
        className="border border-[var(--color-line)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-hover)]"
      >
        View Owned
      </button>
    ) : undefined;

  return (
    <EmptyState
      icon="▤"
      title={copy.title}
      description={copy.description}
      {...(copy.action ? { action: { label: EMPTY_STATE_ACTION_LABELS[copy.action], onClick: onNewArtifact } } : {})}
      {...(copy.snippet ? { snippet: copy.snippet } : {})}
      {...(secondary ? { secondary } : {})}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Grid card (UI-UX U4)                                                */
/* ------------------------------------------------------------------ */

function ArtifactCard({
  artifact,
  folderPath,
  onOpenFolder,
  onToggleStar,
  onDuplicate,
  onSaveAsTemplate,
  moveTargets,
  onMoveToFolder,
  onDelete,
  fileTarget,
  onFile,
  isDragging,
  onDragStart,
  onDragEnd,
}: {
  artifact: ArtifactSummary;
  folderPath: string | null;
  onOpenFolder: (folderId: string | null) => void;
  onToggleStar: () => void;
  onDuplicate: () => void;
  onSaveAsTemplate: () => void;
  moveTargets: FolderMoveTarget[];
  onMoveToFolder: (slug: string, folderId: string | null) => void;
  onDelete: (artifact: ArtifactSummary) => void;
  fileTarget: FolderView | null;
  onFile: () => void;
  isDragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const coverPress = useCoverPress(() => setActionsOpen(true));
  const canDrag = artifact.role === 'owner';
  const typeLabel = TYPE_LABELS[artifact.type] ?? artifact.type;
  return (
    <li
      draggable={canDrag}
      onMouseEnter={preloadArtifactPage}
      onFocus={preloadArtifactPage}
      onDragStart={(event) => {
        if (!canDrag) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData(ARTIFACT_DRAG_MIME, artifact.slug);
        event.dataTransfer.setData('text/plain', `artifact:${artifact.slug}`);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      data-testid={`artifact-card-${artifact.slug}`}
      className={`library-card curio-card flex flex-col overflow-hidden border border-[var(--color-line)] ${
        canDrag ? 'cursor-grab active:cursor-grabbing' : ''
      } ${isDragging ? 'opacity-50' : ''}`}
    >
      <div className="relative">
        <Link to={`/a/${artifact.slug}`} tabIndex={-1} draggable={false} aria-label={`Open ${artifact.title}`} className="library-cover block" {...coverPress}>
          <ArtifactArtwork artifact={artifact} glyph={artifact.icon ?? typeGlyph(artifact.type)} />
        </Link>
        <div className="absolute left-2 top-2 flex items-center gap-1">
          {canDrag ? (
            <span
              aria-hidden="true"
              className="grid h-7 w-7 place-items-center rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-faint)]"
            >
              <GripVertical className="h-3.5 w-3.5" />
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onToggleStar}
          aria-pressed={Boolean(artifact.starred)}
          aria-label={artifact.starred ? `Unstar ${artifact.title}` : `Star ${artifact.title}`}
          data-touch-target
          className={`absolute right-2 top-2 grid min-h-[44px] min-w-[44px] place-items-center rounded-[var(--radius-control)] border text-sm sm:h-9 sm:w-9 sm:min-h-0 sm:min-w-0 ${
            artifact.starred
              ? 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
              : 'border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink-soft)]'
          }`}
        >
          {artifact.starred ? '★' : '☆'}
        </button>
      </div>

      <div className="flex flex-1 flex-col gap-2 p-3.5">
        <Link
          to={`/a/${artifact.slug}`}
          title={artifact.title}
          className="library-card-title line-clamp-2 break-words text-[16px] font-semibold leading-snug text-[var(--color-ink)] hover:text-[var(--color-accent)]"
        >
          {artifact.title}
        </Link>

        {artifact.description ? (
          <p className="line-clamp-2 text-xs text-[var(--color-muted)]">{artifact.description}</p>
        ) : null}

        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 font-mono text-[11px] text-[var(--color-muted)]">
          <span className="uppercase tracking-[0.1em] text-[var(--color-ink-soft)]">{typeLabel}</span>
          <span aria-hidden="true">·</span>
          <span>v{artifact.current_version}</span>
          <span aria-hidden="true">·</span>
          <span>{formatRelative(artifact.updated_at)}</span>
          {artifact.owner_email ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 truncate" title={artifact.owner_email}>
                {artifact.role === 'owner' ? 'You' : artifact.owner_email}
              </span>
            </>
          ) : null}
        </p>

        <div className="flex flex-wrap items-center gap-1">
          {folderPath && artifact.folder_id ? (
            <button
              type="button"
              onClick={() => onOpenFolder(artifact.folder_id ?? null)}
              title={`In folder: ${folderPath}`}
              data-testid="artifact-folder-badge"
              className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-control)] border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            >
              <Folder className="h-3 w-3 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              <span className="truncate">{folderPath}</span>
            </button>
          ) : null}
          {artifact.is_template ? (
            <span
              data-testid="artifact-template-badge"
              className="border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-ink)]"
            >
              {artifact.template_visibility === 'workspace' ? 'Workspace template' : 'Template'}
              {artifact.template_category ? ` · ${artifact.template_category}` : ''}
            </span>
          ) : null}
          {artifact.public ? (
            <span className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-warning)]">
              Public
            </span>
          ) : null}
          {artifact.expires_at ? (
            <span
              data-testid="artifact-expiry-badge"
              className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-warning)]"
            >
              Expires {new Date(artifact.expires_at).toLocaleDateString()}
            </span>
          ) : null}
          {artifact.legal_hold ? (
            <span className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-danger)]">
              Legal hold
            </span>
          ) : null}
          {artifact.role && artifact.role !== 'owner' ? (
            <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-ink-soft)]">
              Shared
            </span>
          ) : null}
          {artifact.forked_from ? (
            <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--color-ink-soft)]">
              fork
            </span>
          ) : null}
          {(artifact.tags ?? []).slice(0, 4).map((value) => (
            <span
              key={value}
              className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]"
            >
              #{value}
            </span>
          ))}
        </div>

        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          <GalleryActivity artifact={artifact} />
          <RowActions
            open={actionsOpen}
            onOpenChange={setActionsOpen}
            artifact={artifact}
            moveTargets={moveTargets}
            onMoveToFolder={onMoveToFolder}
            onDelete={onDelete}
            onDuplicate={onDuplicate}
            onSaveAsTemplate={onSaveAsTemplate}
            fileTarget={fileTarget}
            onFile={onFile}
          />
        </div>
      </div>
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Table view (UI-UX U4): sortable columns, selection, quick actions.  */
/* ------------------------------------------------------------------ */

function GalleryActivity({ artifact }: { artifact: ArtifactSummary }) {
  const review = artifact.open_proposals && ['owner', 'co_owner', 'editor'].includes(artifact.role ?? '');
  const note = [artifact.last_client, artifact.last_change].filter(Boolean).join(' · ');
  return (
    <div className="min-w-0 space-y-1 text-xs text-[var(--color-muted)]">
      {review ? <Link to={`/a/${artifact.slug}?proposals=1`} className="review-link inline-block py-1 font-medium text-[var(--color-accent)] hover:underline">
        Review {artifact.open_proposals} {artifact.open_proposals === 1 ? 'proposal' : 'proposals'}
      </Link> : null}
      {artifact.active_editors ? <p>{artifact.active_editors} in the live room</p> : null}
      {note ? <p className="max-w-64 truncate" title={note}>{note}</p> : null}
    </div>
  );
}

function ArtifactTable({
  items,
  folderPathById,
  onOpenFolder,
  sort,
  onSort,
  selectedSlugs,
  onToggleSelect,
  onSelectAll,
  onToggleStar,
  onDuplicate,
  onSaveAsTemplate,
  moveTargets,
  onMoveToFolder,
  onDelete,
  fileTarget,
  onFile,
  activeDrag,
  onDragChange,
}: {
  items: ArtifactSummary[];
  folderPathById: Map<string, string>;
  onOpenFolder: (folderId: string | null) => void;
  sort: { column: SortColumn; direction: SortDirection };
  onSort: (column: SortColumn) => void;
  selectedSlugs: Set<string>;
  onToggleSelect: (slug: string) => void;
  onSelectAll: (selectAll: boolean) => void;
  onToggleStar: (artifact: ArtifactSummary) => void;
  onDuplicate: (slug: string) => void;
  onSaveAsTemplate: (artifact: ArtifactSummary) => void;
  moveTargets: FolderMoveTarget[];
  onMoveToFolder: (slug: string, folderId: string | null) => void;
  onDelete: (artifact: ArtifactSummary) => void;
  fileTarget: FolderView | null;
  onFile: (slug: string) => void;
  activeDrag: ActiveDrag;
  onDragChange: (drag: ActiveDrag) => void;
}) {
  const allSelected = items.length > 0 && items.every((item) => selectedSlugs.has(item.slug));
  const someSelected = items.some((item) => selectedSlugs.has(item.slug));

  const headerRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (headerRef.current) headerRef.current.indeterminate = someSelected && !allSelected;
  }, [someSelected, allSelected]);

  return (
    <HorizontalScrollContainer data-testid="gallery-table">
      <table className="w-full min-w-[42rem] border-collapse text-sm">
        <thead>
          <tr className="border-b border-[var(--color-line)] text-left">
            <th scope="col" className="w-9 p-2">
              <input
                ref={headerRef}
                type="checkbox"
                checked={allSelected}
                onChange={(event) => onSelectAll(event.target.checked)}
                aria-label="Select all artifacts"
                className="min-h-[22px] min-w-[22px]"
              />
            </th>
            {SORT_COLUMNS.map((column) => (
              <th
                key={column.id}
                scope="col"
                aria-sort={sort.column === column.id ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                className={`p-2 whitespace-nowrap ${column.id === 'owner' ? 'hidden 2xl:table-cell' : ''}`}
              >
                <button
                  type="button"
                  onClick={() => onSort(column.id)}
                  className="flex items-center gap-1 font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                >
                  {column.label}
                  <span aria-hidden="true" className="text-xs">
                    {sort.column === column.id ? (sort.direction === 'asc' ? '▲' : '▼') : '↕'}
                  </span>
                </button>
              </th>
            ))}
            <th scope="col" className="p-2">
              <span className="sr-only">Status</span>
            </th>
            <th scope="col" className="w-12 p-2">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="curio-gallery-table">
          {items.map((artifact) => {
            const canDrag = artifact.role === 'owner';
            const dragging = activeDrag?.kind === 'artifact' && activeDrag.slug === artifact.slug;
            const folderPath = artifact.folder_id ? folderPathById.get(artifact.folder_id) ?? null : null;
            const depth = folderPath ? folderPath.split(' / ').length - 1 : 0;
            return (
            <tr
              key={artifact.slug}
              draggable={canDrag}
              onDragStart={(event) => {
                if (!canDrag) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.setData(ARTIFACT_DRAG_MIME, artifact.slug);
                event.dataTransfer.setData('text/plain', `artifact:${artifact.slug}`);
                event.dataTransfer.effectAllowed = 'move';
                onDragChange({ kind: 'artifact', slug: artifact.slug, title: artifact.title });
              }}
              onDragEnd={() => onDragChange(null)}
              data-testid={`artifact-row-${artifact.slug}`}
              className={`border-b border-[var(--color-line)] ${selectedSlugs.has(artifact.slug) ? 'bg-[var(--color-surface-hover)]' : 'hover:bg-[var(--color-surface-hover)]'} ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''} ${dragging ? 'opacity-50' : ''}`}
            >
              <td className="p-2">
                <input
                  type="checkbox"
                  checked={selectedSlugs.has(artifact.slug)}
                  onChange={() => onToggleSelect(artifact.slug)}
                  aria-label={`Select ${artifact.title}`}
                  className="min-h-[22px] min-w-[22px]"
                />
              </td>
              <td className="max-w-[18rem] p-2" style={depth > 0 ? { paddingLeft: `${8 + depth * 14}px` } : undefined}>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onToggleStar(artifact)}
                    aria-pressed={Boolean(artifact.starred)}
                    aria-label={artifact.starred ? `Unstar ${artifact.title}` : `Star ${artifact.title}`}
                    data-touch-target
                    className={`grid min-h-[44px] min-w-[44px] shrink-0 place-items-center border text-sm sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0 ${
                      artifact.starred
                        ? 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                        : 'border-[var(--color-line)]'
                    }`}
                  >
                    {artifact.starred ? '★' : '☆'}
                  </button>
                  <div className="min-w-0">
                    <Link
                      to={`/a/${artifact.slug}`}
                      title={artifact.title}
                      onMouseEnter={preloadArtifactPage}
                      onFocus={preloadArtifactPage}
                      className="block truncate text-[16px] font-semibold text-[var(--color-ink)] hover:text-[var(--color-accent)] hover:underline"
                    >
                      {artifact.title}
                    </Link>
                    <GalleryActivity artifact={artifact} />
                    {folderPath ? (
                      <button
                        type="button"
                        onClick={() => onOpenFolder(artifact.folder_id ?? null)}
                        title={`In folder: ${folderPath}`}
                        data-testid="artifact-folder-badge"
                        className="mt-0.5 inline-flex max-w-[14rem] items-center gap-1 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
                      >
                        <Folder className="h-3 w-3 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                        <span className="truncate">{folderPath}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              </td>
              <td className="whitespace-nowrap p-2 font-mono text-xs text-[var(--color-ink-soft)]">{TYPE_LABELS[artifact.type] ?? artifact.type}</td>
              <td className="hidden max-w-[9rem] truncate p-2 text-xs text-[var(--color-muted)] 2xl:table-cell" title={artifact.owner_email ?? undefined}>
                {artifact.owner_email ?? '—'}
              </td>
              <td className="whitespace-nowrap p-2 font-mono text-xs text-[var(--color-muted)]">{artifact.role ?? '—'}</td>
              <td className="whitespace-nowrap p-2 font-mono text-xs text-[var(--color-muted)]">v{artifact.current_version}</td>
              <td className="whitespace-nowrap p-2 font-mono text-xs text-[var(--color-muted)]">{formatRelative(artifact.updated_at)}</td>
              <td className="p-2">
                <div className="flex flex-wrap items-center gap-1">
                  {artifact.public ? (
                    <span className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-warning)]">
                      Public
                    </span>
                  ) : null}
                  {artifact.legal_hold ? (
                    <span className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-danger)]">
                      Legal hold
                    </span>
                  ) : null}
                  {(artifact.tags ?? []).slice(0, 2).map((value) => (
                    <span key={value} className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-ink-soft)]">
                      #{value}
                    </span>
                  ))}
                </div>
              </td>
              <td className="p-2 text-right">
                <RowActions
                  artifact={artifact}
                  moveTargets={moveTargets}
                  onMoveToFolder={onMoveToFolder}
                  onDelete={onDelete}
                  onDuplicate={() => onDuplicate(artifact.slug)}
                  onSaveAsTemplate={() => onSaveAsTemplate(artifact)}
                  fileTarget={fileTarget}
                  onFile={() => onFile(artifact.slug)}
                />
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </HorizontalScrollContainer>
  );
}

/* ------------------------------------------------------------------ */
/* Row quick-action menu (UI-UX U4): Open, Share, History, Download,    */
/* Duplicate, Save as template, Move to folder, File into, Delete.      */
/* ------------------------------------------------------------------ */

/** A folder the caller owns, labelled by full path, offered as a move target. */
export interface FolderMoveTarget {
  id: string;
  /** Hierarchical path, e.g. "Engineering / RFCs". */
  label: string;
}

const MENU_ITEM_CLASS =
  'flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]';

function RowActions({
  open,
  onOpenChange,
  artifact,
  moveTargets,
  onMoveToFolder,
  onDelete,
  onDuplicate,
  onSaveAsTemplate,
  fileTarget,
  onFile,
}: {
  artifact: ArtifactSummary;
  moveTargets: FolderMoveTarget[];
  onMoveToFolder: (slug: string, folderId: string | null) => void;
  onDelete: (artifact: ArtifactSummary) => void;
  onDuplicate: () => void;
  onSaveAsTemplate: () => void;
  fileTarget: FolderView | null;
  onFile: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isOwner = artifact.role === 'owner';
  return (
    <DropdownMenu.Root {...(open !== undefined && onOpenChange ? { open, onOpenChange } : {})}>
      <DropdownMenu.Trigger
        className="grid min-h-[44px] min-w-[44px] place-items-center border border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] sm:h-9 sm:w-9 sm:min-h-0 sm:min-w-0"
        aria-label={`Actions for ${artifact.title}`}
        data-testid={`artifact-row-menu-${artifact.slug}`}
        data-touch-target
      >
        <span aria-hidden="true">⋯</span>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="curio-overlay-shadow z-50 min-w-44 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
        >
          <DropdownMenu.Item asChild>
            <Link to={`/a/${artifact.slug}`} className={MENU_ITEM_CLASS}>
              Open
            </Link>
          </DropdownMenu.Item>
          {isOwner || artifact.can_invite ? (
            <DropdownMenu.Item asChild>
              <Link to={`/a/${artifact.slug}?share=1`} className={MENU_ITEM_CLASS}>
                Share
              </Link>
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Item asChild>
            <Link to={`/a/${artifact.slug}/history`} className={MENU_ITEM_CLASS}>
              History
            </Link>
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild>
            <a
              href={`/api/v1/artifacts/${artifact.slug}/download`}
              download
              data-testid={`row-download-${artifact.slug}`}
              className={MENU_ITEM_CLASS}
            >
              <Download className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              Download
            </a>
          </DropdownMenu.Item>
          {isOwner ? (
            <DropdownMenu.Item onSelect={onDuplicate} className={MENU_ITEM_CLASS}>
              Duplicate
            </DropdownMenu.Item>
          ) : null}
          {!artifact.forking_disabled || isOwner ? (
            <DropdownMenu.Item
              onSelect={onSaveAsTemplate}
              data-testid={`save-as-template-row-${artifact.slug}`}
              className={MENU_ITEM_CLASS}
            >
              Save as template…
            </DropdownMenu.Item>
          ) : null}
          {isOwner ? (
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger
                data-testid={`row-move-to-folder-trigger-${artifact.slug}`}
                className={`${MENU_ITEM_CLASS} data-[state=open]:bg-[var(--color-surface-hover)]`}
              >
                <FolderInput className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                <span className="truncate">Move to folder</span>
                <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent
                  sideOffset={4}
                  data-testid={`row-move-to-folder-menu-${artifact.slug}`}
                  className="curio-scrollbar curio-overlay-shadow z-50 max-h-72 min-w-48 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
                >
                  <DropdownMenu.Item
                    onSelect={() => onMoveToFolder(artifact.slug, null)}
                    data-testid={`row-move-to-folder-none-${artifact.slug}`}
                    className="flex cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                  >
                    <span>No folder (root)</span>
                    {!artifact.folder_id ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
                    ) : null}
                  </DropdownMenu.Item>
                  {moveTargets.length > 0 ? (
                    <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
                  ) : null}
                  {moveTargets.map((target) => (
                    <DropdownMenu.Item
                      key={target.id}
                      onSelect={() => onMoveToFolder(artifact.slug, target.id)}
                      data-testid={`row-move-to-folder-option-${target.id}`}
                      className="flex cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                    >
                      <span className="truncate">{target.label}</span>
                      {artifact.folder_id === target.id ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
                      ) : null}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
          ) : null}
          {fileTarget ? (
            <DropdownMenu.Item onSelect={onFile} className={MENU_ITEM_CLASS}>
              File into {fileTarget.name}
            </DropdownMenu.Item>
          ) : null}
          {isOwner ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
              <DropdownMenu.Item
                disabled={Boolean(artifact.legal_hold)}
                onSelect={() => onDelete(artifact)}
                data-testid={`row-delete-${artifact.slug}`}
                className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-danger)] outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--color-danger-soft)]"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{artifact.legal_hold ? 'Delete (legal hold)' : 'Delete'}</span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/* ------------------------------------------------------------------ */
/* Bulk action bar (UI-UX U4).                                         */
/* ------------------------------------------------------------------ */

function BulkActionBar({
  count,
  moveTargets,
  busy,
  tagDraft,
  onTagDraft,
  onMoveToFolder,
  onAddTag,
  onClear,
}: {
  count: number;
  moveTargets: FolderMoveTarget[];
  busy: boolean;
  tagDraft: string;
  onTagDraft: (value: string) => void;
  onMoveToFolder: (folderId: string | null) => void;
  onAddTag: () => void;
  onClear: () => void;
}) {
  return (
    <div
      className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] p-3 text-sm"
      data-testid="bulk-action-bar"
      role="region"
      aria-label="Bulk actions"
    >
      <span className="font-mono text-[var(--color-ink)]">{count} selected</span>
      <label className="sr-only" htmlFor="bulk-folder">
        Move selection to folder
      </label>
      <CurioSelect
        id="bulk-folder"
        aria-label="Move selection to folder"
        value=""
        placeholder="Move to folder…"
        disabled={busy}
        onChange={(val) => {
          if (!val) return;
          onMoveToFolder(val === ROOT_FOLDER_VALUE ? null : val);
        }}
        options={[
          { value: ROOT_FOLDER_VALUE, label: 'No folder (root)' },
          ...moveTargets.map((target) => ({ value: target.id, label: target.label })),
        ]}
      />
      <label className="sr-only" htmlFor="bulk-tag">
        Add tag to selection
      </label>
      <input
        id="bulk-tag"
        value={tagDraft}
        disabled={busy}
        onChange={(event) => onTagDraft(event.target.value)}
        placeholder="tag"
        className="w-24 border border-[var(--color-line)] px-2 py-1.5"
      />
      <button
        type="button"
        disabled={busy || tagDraft.trim().length === 0}
        onClick={onAddTag}
        className="border border-[var(--color-line)] px-2 py-1.5 hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
      >
        Add tag
      </button>
      <button
        type="button"
        onClick={onClear}
        className="ml-auto border border-[var(--color-line)] px-2 py-1.5 text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
      >
        Clear selection
      </button>
    </div>
  );
}

function typeGlyph(type: string): string {
  switch (type) {
    case 'text/markdown':
      return '¶';
    case 'text/csv':
      return '▦';
    case 'application/json':
      return '{}';
    case 'image/svg+xml':
      return '◈';
    case 'application/vnd.curio.mermaid':
      return '⤳';
    case 'application/vnd.curio.react':
      return '⚛';
    case 'text/html':
      return '<>';
    case 'application/vnd.curio.slides':
      return '▸';
    case 'application/vnd.excalidraw+json':
      return '✎';
    default:
      return '▤';
  }
}
