import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCoverPress } from '../lib/touch';
import { CurioSelect } from '../components/CurioSelect';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ArrowRight,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Download,
  Folder,
  FolderInput,
  Grid2X2,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import {
  api,
  ApiError,
  ARTIFACT_SORT_VALUES,
  prefetchViewerDescriptor,
  recentArtifactList,
  type ArtifactSort,
  type ArtifactSummary,
  type FolderView,
  type MeResponse,
} from '../lib/api';
import { ARTIFACT_DRAG_MIME, FolderTree, type ActiveDrag } from '../components/FolderTree';
import { EmptyState } from '../components/EmptyState';
import { ArtifactArtwork } from '../components/LibraryArtwork';
import { prepareThumbnails } from '../components/thumbnails/LiveThumbnail';
import { useMediaQuery, useNavRailExtras, LG_QUERY } from '../components/Layout';
import { SkeletonCard, SkeletonRow } from '../components/Skeleton';
import { Avatar, SearchBox, StatusPill, useSlashFocus } from '../components/ui';
import { StarBurst } from '../components/ui/MotionPrimitives';
import {
  prefersReducedMotion,
  startAppViewTransition,
  supportsScrollDriven,
  updateSpotlightCoords,
  useDiscretePresence,
  useHeroTransitionSlug,
} from '../lib/motion';
import { useToast } from '../components/ToastProvider';
import { useAnnounce } from '../components/LiveAnnouncer';
import { preloadArtifactPage } from '../App';
import './library.css';

const GettingStarted = lazy(() => import('../components/GettingStarted.tsx'));
let gettingStartedPreloaded = false;
/** Warm the guide chunk on hover/focus of its toggle so opening the modal never waits on a fetch. */
function preloadGettingStarted(): void {
  if (gettingStartedPreloaded) return;
  gettingStartedPreloaded = true;
  void import('../components/GettingStarted.tsx');
}
import { GUIDE_STEP_IDS, guideStepFromParam } from '../components/guideSteps';
import { replaceSearchParams, withParam } from '../lib/deepLinks';
import { useDialogFocusRestore } from '../lib/workspaceFocus';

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

const DEFAULT_SORT: ArtifactSort = 'updated:desc';
const ARTIFACT_SORT_SET = new Set<string>(ARTIFACT_SORT_VALUES);

const GALLERY_VIEW_KEY = 'curio:gallery-view';
const PAGE_SIZE = 10;

/** Sentinel option value for the "Move to folder…" selects: unfile back to the library root. */
const ROOT_FOLDER_VALUE = '__root__';

const TYPE_LABELS: Record<string, string> = {
  'text/markdown': 'Markdown',
  'application/vnd.curio.react': 'React',
  'text/html': 'HTML',
  'application/vnd.curio.board+json': 'Board',
  'application/vnd.curio.slides': 'Slides',
  'application/vnd.curio.mermaid': 'Mermaid',
  'application/vnd.excalidraw+json': 'Excalidraw',
  'text/csv': 'CSV',
  'application/vnd.curio.code': 'Code',
  'application/json': 'JSON',
  'image/svg+xml': 'SVG',
  'text/plain': 'Text',
};

const TYPE_ORDER = Object.keys(TYPE_LABELS);

/** Shared server-side sort options for both grid and list views. */
const SORT_OPTIONS: { value: ArtifactSort; label: string }[] = [
  { value: 'updated:desc', label: 'Recently updated' },
  { value: 'updated:asc', label: 'Oldest update' },
  { value: 'title:asc', label: 'Title A–Z' },
  { value: 'title:desc', label: 'Title Z–A' },
  { value: 'type:asc', label: 'Type' },
  { value: 'version:desc', label: 'Newest version' },
  { value: 'owner:asc', label: 'Owner' },
  { value: 'role:asc', label: 'Role' },
];

/** Page titles per scope; a folder overrides with its own name. */
const SCOPE_LABELS: Record<Scope, string> = {
  mine: 'Artifacts',
  shared: 'Shared with me',
  public: 'Public',
  session: 'This session',
  templates: 'Templates',
  folder: 'Folder',
};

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

/**
 * Public workspace name for the gallery crumb. `/auth/config` is already a public
 * metadata endpoint and the result is cached for the session, so revisiting the
 * library never re-requests it (and no artifact content is ever involved).
 */
let workspaceNamePromise: Promise<string> | null = null;
function loadWorkspaceName(): Promise<string> {
  workspaceNamePromise ??= api
    .authConfig()
    .then((config) => config?.branding?.name?.trim() || 'Curio')
    .catch(() => 'Curio');
  return workspaceNamePromise;
}

function useWorkspaceName(): string {
  const [name, setName] = useState('Curio');
  useEffect(() => {
    let active = true;
    void loadWorkspaceName().then((value) => {
      if (active) setName(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return name;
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
      title: 'No matching artifacts',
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

/** Apply one optimistic star toggle to the visible rows; unstarring a starred-only row removes it. */
export function applyOptimisticStar(
  items: readonly ArtifactSummary[],
  slug: string,
  starred: boolean,
  starredOnly: boolean,
): { items: ArtifactSummary[]; totalDelta: number } {
  if (starredOnly && !starred) {
    return { items: items.filter((item) => item.slug !== slug), totalDelta: -1 };
  }
  return {
    items: items.map((item) => (item.slug === slug ? { ...item, starred } : item)),
    totalDelta: 0,
  };
}

/** Move a known starred count by a toggle delta, never below zero. Unknown stays unknown. */
export function adjustStarredCount(current: number | null | undefined, delta: number): number | null {
  if (typeof current !== 'number' || !Number.isFinite(current)) return null;
  return Math.max(0, current + delta);
}

/** Delay before an empty workspace offers the Getting started guide (cancelled by any interaction). */
const GUIDE_OFFER_DELAY_MS = 700;

/** Gallery: tabs, folders, grid/table views, bulk actions, starring, and tags (WEB-1, AC-7, UI-UX U4). */
export function GalleryPage({ me, baseUrl }: PageProps) {
  const guideKey = `curio:setup:${me?.user?.id}`;
  const [guideOpen, setGuideOpen] = useState<boolean | null>(() => {
    // Deep link: `/?guide=1` opens the guide whatever was remembered.
    if (new URLSearchParams(window.location.search).get('guide') === '1') return true;
    try {
      const saved = localStorage.getItem(guideKey);
      return saved === null ? null : saved === 'open';
    } catch { return null; }
  });
  const [ownedLoaded, setOwnedLoaded] = useState(false);
  const guideToggle = useRef<HTMLButtonElement>(null);
  // An empty workspace offers the guide once the page has settled, and only if the person has
  // not started doing something (a click or key press): it never lands on top of their action.
  // The Getting started button stays available either way.
  const userActedRef = useRef(false);
  const guideOfferTimer = useRef<number | null>(null);
  useEffect(() => {
    const acted = () => {
      userActedRef.current = true;
      if (guideOfferTimer.current !== null) window.clearTimeout(guideOfferTimer.current);
      guideOfferTimer.current = null;
    };
    window.addEventListener('pointerdown', acted, true);
    window.addEventListener('keydown', acted, true);
    return () => {
      window.removeEventListener('pointerdown', acted, true);
      window.removeEventListener('keydown', acted, true);
      if (guideOfferTimer.current !== null) window.clearTimeout(guideOfferTimer.current);
    };
  }, []);
  const offerGuide = useCallback((empty: boolean) => {
    if (!empty) {
      setGuideOpen((current) => current ?? false);
      return;
    }
    if (userActedRef.current || guideOfferTimer.current !== null) return;
    guideOfferTimer.current = window.setTimeout(() => {
      guideOfferTimer.current = null;
      if (!userActedRef.current) setGuideOpen((current) => current ?? true);
    }, GUIDE_OFFER_DELAY_MS);
  }, []);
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
  /* Public branding metadata for the crumb; cached across mounts and always a hook. */
  const workspaceName = useWorkspaceName();
  const scopeParam = searchParams.get('scope');
  const folderIdParam = searchParams.get('folder');
  const scope: Scope =
    folderIdParam !== null
      ? 'folder'
      : scopeParam === 'shared' || scopeParam === 'public' || scopeParam === 'session' || scopeParam === 'templates'
        ? scopeParam
        : 'mine';
  const selectedFolder = folderIdParam;
  /** Search, type, tag, and sort survive scope/folder switches (they are their own deep-link keys). */
  const keepFilterParams = (prev: URLSearchParams, extra: Record<string, string>): URLSearchParams => {
    const next = new URLSearchParams(extra);
    for (const key of ['q', 'type', 'tag', 'sort', 'guide', 'step']) {
      const value = prev.get(key);
      if (value) next.set(key, value);
    }
    return next;
  };
  const setScope = useCallback(
    (next: Scope) => {
      setSearchParams((prev) => keepFilterParams(prev, next === 'mine' ? {} : { scope: next }), { replace: true });
    },
    [setSearchParams],
  );
  const openFolder = useCallback(
    (folderId: string | null) => {
      setSearchParams((prev) => keepFilterParams(prev, folderId ? { folder: folderId } : {}), { replace: true });
    },
    [setSearchParams],
  );
  // Deep links: `?q=`, `?type=` and `?tag=` restore the filters and follow them (debounced).
  const [query, setQuery] = useState(() => searchParams.get('q') ?? '');
  const [type, setType] = useState(() => searchParams.get('type') ?? '');
  const [tag, setTag] = useState(() => searchParams.get('tag') ?? '');
  const [debouncedQuery, setDebouncedQuery] = useState(() => searchParams.get('q') ?? '');
  const [debouncedTag, setDebouncedTag] = useState(() => searchParams.get('tag') ?? '');
  useEffect(() => {
    replaceSearchParams(setSearchParams, (prev) => {
        let next = withParam(prev, 'q', debouncedQuery.trim() || null);
        next = withParam(next, 'type', type || null);
        next = withParam(next, 'tag', debouncedTag.trim() || null);
        return next;
    });
  }, [debouncedQuery, type, debouncedTag, setSearchParams]);
  // Deep link: `?guide=1&step=<id>` mirrors the Getting started guide.
  useEffect(() => {
    replaceSearchParams(setSearchParams, (prev) => {
        const next = guideOpen ? withParam(prev, 'guide', '1') : withParam(withParam(prev, 'guide', null), 'step', null);
        return next;
    });
  }, [guideOpen, setSearchParams]);
  const guideStepParam = searchParams.get('step');
  const guideInitialStep = useMemo(() => guideStepFromParam(guideStepParam), [guideStepParam]);
  const onGuideStep = useCallback(
    (step: number) => {
      replaceSearchParams(setSearchParams, (prev) => {
          if (prev.get('guide') !== '1') return prev;
          const next = withParam(prev, 'step', GUIDE_STEP_IDS[step] ?? null);
          return next;
      });
    },
    [setSearchParams],
  );
  /* The rail's Starred link, the small-screen chip row and the Filters popover all
     drive one URL-backed starred filter (?starred=1). */
  const starredOnly = searchParams.get('starred') === '1';
  const rawPage = Number(searchParams.get('page'));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const setPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.floor(nextPage));
      const params = new URLSearchParams(searchParams);
      if (clamped <= 1) params.delete('page');
      else params.set('page', String(clamped));
      setSearchParams(params, { replace: false });
      const reduceMotion =
        typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
    },
    [searchParams, setSearchParams],
  );
  const setStarredOnly = useCallback(
    (next: boolean) => {
      const params = new URLSearchParams(searchParams);
      params.delete('page');
      if (next) params.set('starred', '1');
      else params.delete('starred');
      setSearchParams(params, { replace: true });
    },
    [searchParams, setSearchParams],
  );
  const rawSort = searchParams.get('sort');
  const sortValue: ArtifactSort =
    rawSort && ARTIFACT_SORT_SET.has(rawSort) ? (rawSort as ArtifactSort) : DEFAULT_SORT;
  const setSortValue = useCallback(
    (next: ArtifactSort) => {
      if (next === sortValue) return;
      const params = new URLSearchParams(searchParams);
      params.delete('page');
      if (next === DEFAULT_SORT) params.delete('sort');
      else params.set('sort', next);
      setSearchParams(params, { replace: false });
    },
    [sortValue, searchParams, setSearchParams],
  );
  const activeSortLabel = SORT_OPTIONS.find((option) => option.value === sortValue)?.label ?? 'Recently updated';
  const [reviewFilter, setReviewFilter] = useState(false);
  const reviewableScope = scope !== 'public' && scope !== 'templates';
  const needsReview = reviewableScope && reviewFilter;
  const [items, setItems] = useState<ArtifactSummary[]>([]);
  const [knownTypes, setKnownTypes] = useState<string[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [folders, setFolders] = useState<FolderView[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [grantEmail, setGrantEmail] = useState('');
  const [grantRole, setGrantRole] = useState('viewer');
  const [sharingChanged, setSharingChanged] = useState(false);
  // Starts true only for authenticated mounts so the first fetch shows the skeleton instead of
  // flashing ScopeEmptyState; unauthenticated views never get stuck on a skeleton.
  const [loading, setLoading] = useState(() => Boolean(me?.authenticated));
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [templateSource, setTemplateSource] = useState<ArtifactSummary | null>(null);
  const [publicAllowed, setPublicAllowed] = useState(false);
  /* Row menu → Delete: soft delete by default, optional permanent delete (CM-8 legal hold gates it). */
  const [pendingDeleteArtifact, setPendingDeleteArtifact] = useState<ArtifactSummary | null>(null);
  const [deletePermanent, setDeletePermanent] = useState(false);
  const [deletingArtifact, setDeletingArtifact] = useState(false);
  // Deleting a card detaches the row menu that opened the dialog, so fall back to the finder.
  const deleteArtifactFocus = useDialogFocusRestore('#gallery-search');
  const foldersFocus = useDialogFocusRestore('[data-testid="library-folders-toggle"]');
  const loadSeqRef = useRef(0);
  const folderLoadSeqRef = useRef(0);
  const policySeqRef = useRef(0);
  const starInFlightRef = useRef(new Set<string>());
  const starredCountRef = useRef<number | null>(null);
  const itemsRef = useRef<ArtifactSummary[]>([]);
  itemsRef.current = items;
  const foldersRef = useRef<FolderView[]>(folders);
  foldersRef.current = folders;

  /* UI-UX U4: persisted grid/table view toggle (smooth View Transition when supported). */
  const [view, setView] = useState<GalleryView>(() => readGalleryView());
  const switchView = useCallback((next: GalleryView) => {
    writeGalleryView(next);
    startAppViewTransition(() => {
      setView(next);
      setSelectedSlugs(new Set());
    });
  }, []);

  /* Scroll-driven header fallback for browsers without animation-timeline: scroll(). */
  const [headScrolled, setHeadScrolled] = useState(false);
  useEffect(() => {
    if (supportsScrollDriven()) return;
    const onScroll = (): void => {
      setHeadScrolled(window.scrollY > 24);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const heroTransitionSlug = useHeroTransitionSlug();
  const [starBurstSlug, setStarBurstSlug] = useState<string | null>(null);
  const starBurstTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (starBurstTimerRef.current !== null) window.clearTimeout(starBurstTimerRef.current);
  }, []);

  const openArtifactWithTransition = useCallback(
    (targetSlug: string) => {
      startAppViewTransition(
        () => {
          navigate(`/a/${targetSlug}`);
        },
        { heroSlug: targetSlug },
      );
    },
    [navigate],
  );

  /* `/` focuses the finder; `?` and typing inside fields are unaffected. */
  const searchRef = useRef<HTMLInputElement | null>(null);
  useSlashFocus(searchRef);

  /* Compact Filters popover: Escape or an outside click closes it and returns focus. */
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersPresence = useDiscretePresence(filtersOpen, 140);
  const filtersPanelRef = useRef<HTMLDivElement | null>(null);
  const filtersTriggerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!filtersOpen) return;
    filtersPanelRef.current?.focus();
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (filtersPanelRef.current?.contains(target) || filtersTriggerRef.current?.contains(target)) return;
      setFiltersOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setFiltersOpen(false);
      filtersTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [filtersOpen]);

  /* Multi-select bulk actions for table view. */
  const [selectedSlugs, setSelectedSlugs] = useState<Set<string>>(new Set());
  const bulkPresence = useDiscretePresence(selectedSlugs.size > 0 && view === 'table', 150);
  const lastBulkCountRef = useRef(0);
  if (selectedSlugs.size > 0) lastBulkCountRef.current = selectedSlugs.size;
  const [bulkTagDraft, setBulkTagDraft] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [activeDrag, setActiveDrag] = useState<ActiveDrag>(null);
  const isLg = useMediaQuery(LG_QUERY);
  const navRailExtras = useNavRailExtras();
  const updateNavCounts = navRailExtras.updateCounts;
  const readStarredCount = useCallback((): number | null => {
    if (starredCountRef.current !== null) return starredCountRef.current;
    if (typeof document === 'undefined') return null;
    const raw = document.querySelector('[data-testid="nav-count-1"]')?.textContent ?? '';
    const parsed = Number.parseInt(raw.replace(/[^\d]/g, ''), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }, []);
  const applyStarredDelta = useCallback(
    (delta: number): void => {
      const next = adjustStarredCount(readStarredCount(), delta);
      if (next === null) return;
      starredCountRef.current = next;
      updateNavCounts({ starred: next });
    },
    [readStarredCount, updateNavCounts],
  );
  // React Router gives setSearchParams a new identity on every URL change. The load reads it
  // through a ref so following state in the URL (?guide, ?step, ?q) never resets and refetches.
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const [foldersOpen, setFoldersOpen] = useState(false);

  const scopeFilterActive = scope === 'public' || scope === 'session';
  const filtersActive = Boolean(query.trim() || type || tag.trim() || starredOnly || needsReview || scopeFilterActive);

  const clearFilters = (): void => {
    setQuery('');
    setType('');
    setTag('');
    setStarredOnly(false);
    setReviewFilter(false);
    if (scopeFilterActive) setScope('mine');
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
    const seq = ++policySeqRef.current;
    if (!me?.user?.is_operator) {
      setPublicAllowed(false);
      return;
    }
    // The public tab is only offered when operator policy enables public links.
    api
      .policies()
      .then((result) => {
        if (policySeqRef.current === seq) {
          setPublicAllowed(Boolean((result.policy as Record<string, unknown>).POLICY_PUBLIC_LINKS));
        }
      })
      .catch(() => {
        if (policySeqRef.current === seq) setPublicAllowed(false);
      });
  }, [me?.user?.is_operator]);

  const loadFolders = useCallback(async () => {
    if (!me?.authenticated) return;
    const seq = ++folderLoadSeqRef.current;
    try {
      const result = await api.folders();
      if (folderLoadSeqRef.current !== seq) return;
      setFolders(result.folders);
    } catch {
      if (folderLoadSeqRef.current === seq) setFolders([]);
    }
  }, [me?.authenticated]);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  /* Reset to page 1 whenever local search/type/tag/review filters change. */
  const filterSignatureRef = useRef<string | null>(null);
  const filterSignature = `${debouncedQuery.trim()}|${type}|${debouncedTag.trim()}|${needsReview ? '1' : '0'}`;
  useEffect(() => {
    if (filterSignatureRef.current === null) {
      filterSignatureRef.current = filterSignature;
      return;
    }
    if (filterSignatureRef.current === filterSignature) return;
    filterSignatureRef.current = filterSignature;
    if (page !== 1) replaceSearchParams(setSearchParams, (prev) => withParam(prev, 'page', null));
  }, [filterSignature, page, setSearchParams]);

  const load = useCallback(
    async () => {
      if (!me?.authenticated) {
        setLoading(false);
        return;
      }
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      // Everything that shapes the page changes together, so cards never shift after they appear.
      const show = (rows: ArtifactSummary[], count: number): void => {
        setItems(rows);
        setTotalItems(count);
        setKnownTypes((current) => {
          // On an unfiltered load for the active scope/folder, refresh from visible rows so
          // stale types disappear; when filtered by type/query, keep previously seen workspace types.
          const base =
            !type && !debouncedQuery.trim() && !debouncedTag.trim() && !starredOnly && !needsReview && page === 1
              ? new Set<string>()
              : new Set(current);
          for (const row of rows) base.add(row.type);
          const next = [...base];
          return next.length === current.length && next.every((v, idx) => v === current[idx]) ? current : next;
        });
        if (scope === 'mine' && !debouncedQuery.trim() && !debouncedTag.trim() && !type && !starredOnly && !needsReview) {
          setOwnedLoaded(true);
          offerGuide(count === 0);
          updateNavCounts({ all: count });
        } else if (scope === 'templates' && !debouncedQuery.trim() && !debouncedTag.trim() && !type && !starredOnly && !needsReview) {
          updateNavCounts({ templates: count });
        } else if (scope === 'shared' && !debouncedQuery.trim() && !debouncedTag.trim() && !type && !starredOnly && !needsReview) {
          updateNavCounts({ shared: count });
        } else if (starredOnly && scope === 'mine' && !debouncedQuery.trim() && !debouncedTag.trim() && !type && !needsReview) {
          starredCountRef.current = count;
          updateNavCounts({ starred: count });
        }
      };
      try {
        const filters = {
          scope,
          ...(debouncedQuery.trim() ? { query: debouncedQuery.trim() } : {}),
          ...(type ? { type } : {}),
          ...(debouncedTag.trim() ? { tag: debouncedTag.trim().toLowerCase() } : {}),
          ...(sortValue !== DEFAULT_SORT ? { sort: sortValue } : {}),
          ...(starredOnly ? { starred: true } : {}),
          ...(needsReview ? { needs_review: true } : {}),
          ...(scope === 'folder' && selectedFolder ? { folder_id: selectedFolder } : {}),
          include_preview: true,
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        };
        // Coming back to a list this tab just showed: paint it now, then let the request correct it.
        const recent = recentArtifactList(filters);
        if (recent && recent.artifacts.length > 0) show(recent.artifacts, recent.total ?? recent.artifacts.length);
        const result = await api.listArtifacts(filters);
        await prepareThumbnails(result.artifacts);
        if (loadSeqRef.current !== seq) return;
        const rows = result.artifacts;
        const count = result.total ?? rows.length;
        // If items were deleted and the current page is now empty beyond page 1, step back.
        const maxPage = Math.max(1, Math.ceil(count / PAGE_SIZE));
        if (page > maxPage) {
          // Reads the live URL, so unrelated keys (?guide, ?step, ?q) never re-run the load.
          replaceSearchParams(setSearchParamsRef.current, (prev) => withParam(prev, 'page', maxPage <= 1 ? null : String(maxPage)));
          return;
        }
        show(rows, count);
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        if (err instanceof ApiError) setError(err.message || 'Could not load artifacts.');
        else setError('Could not load artifacts.');
      } finally {
        if (loadSeqRef.current === seq) setLoading(false);
      }
    },
    [me, scope, debouncedQuery, type, debouncedTag, sortValue, starredOnly, needsReview, selectedFolder, page, updateNavCounts, offerGuide],
  );

  // Before paint, so a remembered list never flashes the skeleton first.
  useLayoutEffect(() => {
    void load();
  }, [load]);

  // A user stream carries invalidations only. Re-run the current authorized query,
  // including filters, rather than inserting an unverified row into the gallery.
  const library = useRef({ scope, load, loadFolders });
  library.current = { scope, load, loadFolders };
  useEffect(() => {
    if (scope === 'shared') setSharingChanged(false);
  }, [scope]);
  useEffect(() => {
    if (!me?.authenticated) return;
    const source = new EventSource('/api/v1/inbox/library-events');
    let timer: number | undefined;
    let initialReady = true;
    let connectionFailed = false;
    const reconcile = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const current = library.current;
        if (current.scope !== 'shared' && current.scope !== 'folder') return;
        void current.load();
        void current.loadFolders();
      }, 80);
    };
    const onReady = () => {
      // The first `ready` fires right after mount, duplicating the initial load. Reconcile only
      // after reconnects (a failed connection) or library changes; focus also reconciles.
      if (initialReady && !connectionFailed) {
        initialReady = false;
        return;
      }
      initialReady = false;
      connectionFailed = false;
      reconcile();
    };
    const changed = () => {
      if (library.current.scope !== 'shared') setSharingChanged(true);
      if (library.current.scope !== 'shared' && library.current.scope !== 'folder') void library.current.loadFolders();
      reconcile();
    };
    source.addEventListener('error', () => {
      connectionFailed = true;
    });
    source.addEventListener('ready', onReady);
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

  /* Workspace artifact types shown in the quick type-chip row below the heading. */
  const availableTypes = useMemo(() => {
    const present = new Set(knownTypes);
    if (type) present.add(type);
    return [...present].sort((a, b) => {
      const ia = TYPE_ORDER.indexOf(a);
      const ib = TYPE_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return (TYPE_LABELS[a] ?? a).localeCompare(TYPE_LABELS[b] ?? b);
    });
  }, [knownTypes, type]);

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

  const toggleStar = useCallback(
    async (artifact: ArtifactSummary): Promise<void> => {
      const slug = artifact.slug;
      if (starInFlightRef.current.has(slug)) return;
      starInFlightRef.current.add(slug);
      const wasStarred = Boolean(artifact.starred);
      const nextStarred = !wasStarred;
      const delta = nextStarred ? 1 : -1;
      const removeRow = starredOnly && wasStarred;
      const originalIndex = itemsRef.current.findIndex((item) => item.slug === slug);
      setError(null);
      if (nextStarred && !prefersReducedMotion()) {
        setStarBurstSlug(slug);
        if (starBurstTimerRef.current !== null) window.clearTimeout(starBurstTimerRef.current);
        starBurstTimerRef.current = window.setTimeout(() => {
          setStarBurstSlug((current) => (current === slug ? null : current));
        }, 460);
      }
      // Optimistic update: flip the row (or remove it from Starred) before the write lands.
      setItems((current) => applyOptimisticStar(current, slug, nextStarred, starredOnly).items);
      if (removeRow) setTotalItems((current) => Math.max(0, current - 1));
      applyStarredDelta(delta);
      try {
        await api.star(slug, nextStarred);
      } catch {
        setItems((current) => {
          if (removeRow) {
            if (current.some((item) => item.slug === slug)) return current;
            const restored = [...current];
            const at = originalIndex < 0 ? restored.length : Math.min(originalIndex, restored.length);
            restored.splice(at, 0, artifact);
            return restored;
          }
          return current.map((item) => (item.slug === slug ? { ...item, starred: wasStarred } : item));
        });
        if (removeRow) setTotalItems((current) => current + 1);
        applyStarredDelta(-delta);
        setError('Could not update the star.');
      } finally {
        starInFlightRef.current.delete(slug);
      }
    },
    [starredOnly, applyStarredDelta],
  );

  const createFolder = async (parentId: string | null = null, explicitName?: string): Promise<void> => {
    const name = (explicitName ?? newFolderName).trim();
    if (!name) return;
    setError(null);
    try {
      const result = await api.createFolder({ name, ...(parentId ? { parent_id: parentId } : {}) });
      if (explicitName === undefined) setNewFolderName('');
      await loadFolders();
      /* Creating from the small-screen drawer lands on the new folder; close the
         drawer so the library (and its new heading) is what the visitor sees. */
      setFoldersOpen(false);
      openFolder(result.folder.id);
      setNotice(`Folder "${result.folder.name}" created.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the folder.');
    }
  };

  const dropArtifactToFolder = useCallback(
    async (slug: string, folderId: string | null): Promise<void> => {
      const artifact = itemsRef.current.find((item) => item.slug === slug);
      const target = folderId ? foldersRef.current.find((folder) => folder.id === folderId) : null;
      setError(null);
      try {
        await api.moveToFolder(slug, folderId);
        const label = artifact?.title ?? slug;
        const summary = target ? `Moved "${label}" to "${target.name}"` : `Moved "${label}" out of folder`;
        toast({ title: summary, tone: 'success' });
        announce(summary);
        await Promise.all([loadFolders(), load()]);
      } catch (err) {
        const message = err instanceof ApiError ? err.message : 'Could not move the artifact.';
        toast({ title: 'Move failed', description: message, tone: 'danger' });
        setError(message);
      }
    },
    [toast, announce, loadFolders, load],
  );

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
        await Promise.all([loadFolders(), load()]);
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

  const fileSelected = useCallback(
    async (slug: string | null): Promise<void> => {
      if (!slug) return;
      setError(null);
      try {
        await api.moveToFolder(slug, selected ? selected.id : null);
        setNotice(selected ? 'Artifact filed into the folder.' : 'Artifact moved out of the folder.');
        await Promise.all([load(), loadFolders()]);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Could not file the artifact.');
      }
    },
    [selected, load, loadFolders],
  );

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
      await Promise.all([loadFolders(), load()]);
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
      await load();
    } finally {
      setBulkBusy(false);
    }
  };

  const duplicate = useCallback(
    async (slug: string): Promise<void> => {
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
    },
    [toast, navigate],
  );

  /* Row menu → Delete opens the Radix confirm dialog; the legal-hold state disables the item
     at the source, and the dialog re-checks nothing else because the API enforces it too. */
  const requestDeleteArtifact = useCallback((artifact: ArtifactSummary): void => {
    setDeletePermanent(false);
    setPendingDeleteArtifact(artifact);
  }, []);
  const saveAsTemplate = useCallback((artifact: ArtifactSummary): void => {
    setTemplateSource(artifact);
  }, []);
  const startArtifactDrag = useCallback((artifact: ArtifactSummary): void => {
    setActiveDrag({ kind: 'artifact', slug: artifact.slug, title: artifact.title });
  }, []);
  const endArtifactDrag = useCallback((): void => {
    setActiveDrag(null);
  }, []);
  const toggleSelect = useCallback((slug: string): void => {
    setSelectedSlugs((current) => {
      const next = new Set(current);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }, []);
  const selectAll = useCallback((selectAllRows: boolean): void => {
    setSelectedSlugs(selectAllRows ? new Set(itemsRef.current.map((item) => item.slug)) : new Set());
  }, []);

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
      await Promise.all([loadFolders(), load()]);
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
  const pageTitle = starredOnly
    ? 'Starred'
    : scope === 'folder'
      ? selected?.name ?? SCOPE_LABELS.folder
      : SCOPE_LABELS[scope];
  /* Scopes not in the primary rail live inside the Filters popover. */
  const activeFilterCount = [
    Boolean(query.trim()),
    Boolean(type),
    Boolean(tag.trim()),
    starredOnly,
    needsReview,
    scopeFilterActive,
  ].filter(Boolean).length;
  /* Re-key only the animated results region when the layout view swaps so the enter animation
     replays; filter/scope/page/SSE updates keep the existing cards mounted and visible. */
  const resultKey = view;
  // Only switching views fades: the first results a visitor is waiting for appear at once.
  const firstViewRef = useRef<typeof view | null>(view);
  useEffect(() => {
    if (firstViewRef.current !== view) firstViewRef.current = null;
  }, [view]);
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  const pageStart = totalItems === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const pageEnd = Math.min(totalItems, (page - 1) * PAGE_SIZE + items.length);
  /* One range sentence for both the visible pager and the screen-reader count, so the announced
     number can never contradict `Page 2 of N` by repeating the library total. */
  const rangeLabel = loading
    ? 'Loading…'
    : totalItems > PAGE_SIZE
      ? `Showing ${pageStart}–${pageEnd} of ${totalItems}`
      : `${totalItems} shown`;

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
    <div className="library-page" data-testid="library-page">
      {isLg && navRailExtras.target
        ? createPortal(
            <div data-testid="library-rail-folders" className="min-w-0">
              {folderNavigation}
            </div>,
            navRailExtras.target,
          )
        : null}

      <header className="library-head" data-scrolled={headScrolled ? 'true' : undefined}>
        <div className="library-head-text">
          <nav aria-label="Breadcrumb" data-testid="library-breadcrumb" className="library-crumb">
            <Link to="/">{workspaceName}</Link>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Library</span>
          </nav>
          <h1 className="library-title">{pageTitle}</h1>
        </div>
        <div className="library-search">
          <label className="sr-only" htmlFor="gallery-search">
            Search artifacts
          </label>
          <SearchBox
            id="gallery-search"
            value={query}
            onChange={setQuery}
            placeholder="Find an artifact…"
            inputRef={searchRef}
          />
        </div>
      </header>

      {availableTypes.length > 0 ? (
        <div
          className="library-type-chips"
          role="group"
          aria-label="Filter by artifact type"
          data-testid="library-type-chips"
        >
          <button
            type="button"
            className="library-type-chip"
            aria-pressed={type === ''}
            onClick={() => startAppViewTransition(() => setType(''))}
          >
            All types
          </button>
          {availableTypes.map((mime) => (
            <button
              key={mime}
              type="button"
              className="library-type-chip"
              aria-pressed={type === mime}
              onClick={() => startAppViewTransition(() => setType(type === mime ? '' : mime))}
            >
              {TYPE_LABELS[mime] ?? mime}
            </button>
          ))}
        </div>
      ) : null}

      {!isLg ? (
        <nav className="filters" aria-label="Library filters" data-testid="library-filters">
          <Link
            to="/"
            aria-current={scope === 'mine' && !selectedFolder && !starredOnly ? 'page' : undefined}
          >
            All
          </Link>
          <Link to="/?starred=1" aria-current={starredOnly ? 'page' : undefined}>
            Starred
          </Link>
          <Link to="/?scope=templates" aria-current={scope === 'templates' ? 'page' : undefined}>
            Templates
          </Link>
          <Link to="/?scope=shared" aria-current={scope === 'shared' ? 'page' : undefined}>
            Shared
          </Link>
          <Link to="/inbox">In review</Link>
          {folders.map((folder) => (
            <Link
              key={folder.id}
              to={`/?folder=${encodeURIComponent(folder.id)}`}
              aria-current={selectedFolder === folder.id ? 'page' : undefined}
              title={folderPathById.get(folder.id) ?? folder.name}
            >
              {folder.name}
            </Link>
          ))}
          <button
            type="button"
            data-testid="library-folders-toggle"
            aria-haspopup="dialog"
            aria-expanded={foldersOpen}
            onClick={() => setFoldersOpen(true)}
          >
            <Folder className="h-3.5 w-3.5" aria-hidden="true" />
            Folders
          </button>
        </nav>
      ) : null}

      {sharingChanged && scope !== 'shared' ? (
        <p role="status" className="mt-3 text-sm">Sharing changed.{' '}
          <button type="button" className="underline" onClick={() => { clearFilters(); setScope('shared'); }}>View shared artifacts</button>
        </p>
      ) : null}

      <section className="min-w-0" aria-label="Artifacts">
        <div className="topline">
          <p className="meta" data-testid="library-count">
            <span aria-hidden="true">
              {totalItems} {totalItems === 1 ? 'artifact' : 'artifacts'} · {activeSortLabel}
            </span>
            <span className="sr-only">{rangeLabel}</span>
          </p>
          <div className="topline-actions">
            <div className="filter-wrap">
              <button
                ref={filtersTriggerRef}
                type="button"
                className="btn btn-soft"
                aria-expanded={filtersOpen}
                aria-controls="gallery-filters"
                data-testid="gallery-filters-toggle"
                onClick={() => setFiltersOpen((current) => !current)}
              >
                <SlidersHorizontal aria-hidden="true" />
                Filters
                {activeFilterCount > 0 ? <span className="filter-badge">{activeFilterCount}</span> : null}
              </button>
              {filtersPresence.mounted ? (
                <div
                  ref={filtersPanelRef}
                  id="gallery-filters"
                  role="dialog"
                  aria-label="Filters"
                  tabIndex={-1}
                  data-closing={filtersPresence.closing ? 'true' : undefined}
                  className="filter-pop curio-overlay-shadow curio-spring-pop"
                >
                  <div className="filter-field">
                    <label className="filter-label" htmlFor="gallery-type">
                      Type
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
                  </div>
                  <div className="filter-field">
                    <label className="filter-label" htmlFor="gallery-tag">
                      Tag
                    </label>
                    <input
                      id="gallery-tag"
                      list="gallery-tag-options"
                      aria-label="Filter by tag"
                      value={tag}
                      onChange={(event) => setTag(event.target.value)}
                      placeholder="Any tag"
                      className="filter-input"
                    />
                    <datalist id="gallery-tag-options">
                      {knownTags.map((value) => (
                        <option key={value} value={value} />
                      ))}
                    </datalist>
                  </div>
                  {scope === 'mine' || scope === 'public' || scope === 'session' ? (
                    <div className="filter-field">
                      <span className="filter-label">Scope</span>
                      <div className="filter-toggles" role="group" aria-label="Filter by scope">
                        <button
                          type="button"
                          aria-pressed={scope === 'mine'}
                          onClick={() => setScope('mine')}
                        >
                          All
                        </button>
                        <button
                          type="button"
                          aria-pressed={scope === 'session'}
                          onClick={() => setScope(scope === 'session' ? 'mine' : 'session')}
                        >
                          This session
                        </button>
                        {publicAllowed ? (
                          <button
                            type="button"
                            aria-pressed={scope === 'public'}
                            onClick={() => setScope(scope === 'public' ? 'mine' : 'public')}
                          >
                            Public
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <div className="filter-toggles">
                    <button type="button" aria-pressed={starredOnly} onClick={() => setStarredOnly(!starredOnly)}>
                      <Star aria-hidden="true" fill={starredOnly ? 'currentColor' : 'none'} />
                      Starred
                    </button>
                    {reviewableScope ? (
                      <button type="button" aria-pressed={needsReview} onClick={() => setReviewFilter(!needsReview)}>
                        Needs review
                      </button>
                    ) : null}
                  </div>
                  <div className="filter-pop-foot">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={clearFilters}
                      disabled={!filtersActive}
                    >
                      Clear filters
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  id="gallery-sort"
                  className="btn btn-soft"
                  aria-label="Sort artifacts"
                  data-testid="gallery-sort-toggle"
                  data-sort={sortValue}
                >
                  <ArrowUpDown aria-hidden="true" />
                  <span>{sortValue === DEFAULT_SORT ? 'Sort' : activeSortLabel}</span>
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  className="curio-overlay-shadow z-50 min-w-[12rem] border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-xs text-[var(--color-ink)]"
                >
                  {SORT_OPTIONS.map((option) => (
                    <DropdownMenu.Item
                      key={option.value}
                      onSelect={() => setSortValue(option.value)}
                      className={`flex cursor-pointer select-none items-center justify-between gap-2 px-2 py-1.5 text-left outline-none data-[highlighted]:bg-[var(--color-surface-hover)] ${
                        sortValue === option.value ? 'font-medium text-[var(--color-ink)]' : 'text-[var(--color-ink-soft)]'
                      }`}
                    >
                      <span>{option.label}</span>
                      {sortValue === option.value ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
                      ) : null}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <div
              className="segmented segmented-grid-2 has-thumb"
              role="group"
              aria-label="Gallery view"
              style={{ ['--seg-index' as string]: view === 'table' ? 1 : 0 }}
            >
              <span className="segmented-thumb" aria-hidden="true" />
              <button
                type="button"
                aria-pressed={view === 'grid'}
                aria-label="Grid view"
                onClick={() => switchView('grid')}
              >
                <Grid2X2 aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={view === 'table'}
                aria-label="List view"
                onClick={() => switchView('table')}
              >
                <Columns3 aria-hidden="true" className="rotate-90" />
              </button>
            </div>
            <button type="button" onClick={() => setCreating(true)} data-testid="library-create" className="btn btn-primary">
              New artifact
            </button>
          </div>
        </div>

        {showSetup ? (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="guide-toggle"
              ref={guideToggle}
              aria-expanded={Boolean(guideOpen)}
              onClick={() => toggleGuide(!guideOpen)}
              onPointerEnter={preloadGettingStarted}
              onFocus={preloadGettingStarted}
              data-testid="getting-started-toggle"
            >
              <span className="guide-toggle__icon" aria-hidden="true">
                <Sparkles />
              </span>
              <span className="guide-toggle__text">
                <span className="guide-toggle__label">{guideOpen ? 'Hide guide' : 'Getting started'}</span>
                <span className="guide-toggle__sub">Connect an agent, publish, review and share</span>
              </span>
              <ArrowRight className="guide-toggle__arrow" aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {showSetup && guideOpen && me.user ? (
          <Suspense fallback={null}>
            <GettingStarted
              user={me.user}
              baseUrl={baseUrl}
              items={items}
              refresh={load}
              dismiss={() => { toggleGuide(false); guideToggle.current?.focus(); }}
              remember={() => toggleGuide(true)}
              initialStep={guideInitialStep}
              onStepChange={onGuideStep}
            />
          </Suspense>
        ) : null}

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

        <div className="curio-screen library-results" key={resultKey} data-first-view={view === firstViewRef.current || undefined} aria-busy={loading || undefined}>
          {loading && items.length === 0 ? (
            view === 'grid' ? (
              <div className="curio-gallery-grid">
                <SkeletonCard />
                <SkeletonCard />
                <SkeletonCard />
              </div>
            ) : (
              <div className="library-skeletons">
                <SkeletonRow />
                <SkeletonRow />
                <SkeletonRow />
                <SkeletonRow />
              </div>
            )
          ) : items.length === 0 ? (
            // The error banner above already explains the empty view; "No matching artifacts"
            // next to it would read as "your filters found nothing" instead of "the load failed".
            error ? null : (
              <ScopeEmptyState
                filtered={filtersActive}
                copy={emptyStateForScope(scope, filtersActive)}
                onNewArtifact={() => setCreating(true)}
                onClearFilters={clearFilters}
                onViewOwned={() => setScope('mine')}
              />
            )
          ) : view === 'grid' ? (
            <ul className="curio-gallery-grid" data-testid="library-grid">
              {items.map((artifact, index) => (
                <ArtifactCard
                  key={artifact.slug}
                  artifact={artifact}
                  eager={index < 6}
                  isHeroTransition={heroTransitionSlug === artifact.slug}
                  starBursting={starBurstSlug === artifact.slug}
                  onOpenArtifact={openArtifactWithTransition}
                  folderPath={artifact.folder_id ? folderPathById.get(artifact.folder_id) ?? null : null}
                  onOpenFolder={openFolder}
                  onToggleStar={toggleStar}
                  onDuplicate={duplicate}
                  onSaveAsTemplate={saveAsTemplate}
                  moveTargets={ownedFolderTargets}
                  onMoveToFolder={dropArtifactToFolder}
                  onDelete={requestDeleteArtifact}
                  fileTarget={selected && scope !== 'folder' ? selected : null}
                  onFile={fileSelected}
                  isDragging={activeDrag?.kind === 'artifact' && activeDrag.slug === artifact.slug}
                  onDragStart={startArtifactDrag}
                  onDragEnd={endArtifactDrag}
                />
              ))}
            </ul>
          ) : (
            <ArtifactList
              items={items}
              folderPathById={folderPathById}
              onOpenFolder={openFolder}
              selectedSlugs={selectedSlugs}
              onToggleSelect={toggleSelect}
              onSelectAll={selectAll}
              onToggleStar={toggleStar}
              starBurstSlug={starBurstSlug}
              onOpenArtifact={openArtifactWithTransition}
              onDuplicate={duplicate}
              onSaveAsTemplate={saveAsTemplate}
              moveTargets={ownedFolderTargets}
              onMoveToFolder={dropArtifactToFolder}
              onDelete={requestDeleteArtifact}
              fileTarget={selected && scope !== 'folder' ? selected : null}
              onFile={fileSelected}
              activeDrag={activeDrag}
              onDragChange={setActiveDrag}
            />
          )}
        </div>

        {bulkPresence.mounted ? (
          <BulkActionBar
            count={selectedSlugs.size || lastBulkCountRef.current}
            closing={bulkPresence.closing}
            busy={bulkBusy}
            tagDraft={bulkTagDraft}
            onTagDraft={setBulkTagDraft}
            moveTargets={ownedFolderTargets}
            onMoveToFolder={(folderId) => void bulkMoveToFolder(folderId)}
            onAddTag={() => void bulkAddTag()}
            onClear={() => setSelectedSlugs(new Set())}
          />
        ) : null}

        <div className="library-foot">
          <span className="meta" data-testid="gallery-range">
            {rangeLabel}
          </span>
          {totalPages > 1 ? (
            <nav aria-label="Pagination" data-testid="gallery-pagination" className="library-pagination">
              <button
                type="button"
                className="btn btn-soft library-page-btn"
                disabled={loading || page <= 1}
                data-testid="gallery-prev-page"
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft aria-hidden="true" />
                Previous
              </button>
              <span className="meta library-page-indicator" data-testid="gallery-page-indicator">
                Page {page} of {totalPages}
              </span>
              <button
                type="button"
                className="btn btn-soft library-page-btn"
                disabled={loading || page >= totalPages}
                data-testid="gallery-next-page"
                onClick={() => setPage(page + 1)}
              >
                Next
                <ChevronRight aria-hidden="true" />
              </button>
            </nav>
          ) : null}
        </div>
      </section>

      {!isLg ? (
        <Dialog.Root open={foldersOpen} onOpenChange={setFoldersOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
            <Dialog.Content
              {...foldersFocus}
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
              if (scope === 'templates') void load();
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
              void load();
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
            {...deleteArtifactFocus}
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
/* Scope-aware empty state                                             */
/* ------------------------------------------------------------------ */

function ScopeEmptyState({
  copy,
  filtered,
  onNewArtifact,
  onClearFilters,
  onViewOwned,
}: {
  copy: EmptyStateCopy;
  /** True when the active filters exclude everything in an otherwise populated library. */
  filtered: boolean;
  onNewArtifact: () => void;
  onClearFilters: () => void;
  onViewOwned: () => void;
}) {
  const secondary =
    copy.secondary === 'clear-filters' ? (
      <button type="button" onClick={onClearFilters} className="btn btn-soft">
        Clear filters
      </button>
    ) : copy.secondary === 'view-owned' ? (
      <button type="button" onClick={onViewOwned} className="btn btn-soft">
        View Owned
      </button>
    ) : undefined;

  return (
    <EmptyState
      icon={filtered ? <Search className="h-6 w-6" aria-hidden="true" /> : '▤'}
      title={copy.title}
      description={copy.description}
      {...(copy.action ? { action: { label: EMPTY_STATE_ACTION_LABELS[copy.action], onClick: onNewArtifact } } : {})}
      {...(copy.snippet ? { snippet: copy.snippet } : {})}
      {...(secondary ? { secondary } : {})}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Grid card: one body link, a star, and a quiet owner/status footer   */
/* ------------------------------------------------------------------ */

/** Warm the artifact route chunk and viewer descriptor on primary pointerdown (before click completes). */
function warmArtifactOnPointerDown(
  event: React.PointerEvent<HTMLElement>,
  slug: string,
): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  preloadArtifactPage();
  prefetchViewerDescriptor(slug);
}

const ArtifactCard = memo(function ArtifactCard({
  artifact,
  eager = false,
  isHeroTransition,
  starBursting,
  onOpenArtifact,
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
  eager?: boolean;
  isHeroTransition: boolean;
  starBursting: boolean;
  onOpenArtifact: (slug: string) => void;
  folderPath: string | null;
  onOpenFolder: (folderId: string | null) => void;
  onToggleStar: (artifact: ArtifactSummary) => void;
  onDuplicate: (slug: string) => void;
  onSaveAsTemplate: (artifact: ArtifactSummary) => void;
  moveTargets: FolderMoveTarget[];
  onMoveToFolder: (slug: string, folderId: string | null) => void;
  onDelete: (artifact: ArtifactSummary) => void;
  fileTarget: FolderView | null;
  onFile: (slug: string) => void;
  isDragging: boolean;
  onDragStart: (artifact: ArtifactSummary) => void;
  onDragEnd: () => void;
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const coverPress = useCoverPress(() => setActionsOpen(true));
  const canDrag = artifact.role === 'owner';
  const typeLabel = TYPE_LABELS[artifact.type] ?? artifact.type;
  const reviewable =
    Boolean(artifact.open_proposals) && ['owner', 'co_owner', 'editor'].includes(artifact.role ?? '');
  const ownerDisplayName = artifact.owner_display_name?.trim() || '';
  const ownerEmail = artifact.owner_email?.trim() || '';
  const ownerName = ownerDisplayName || ownerEmail || 'Owner';
  const ownerIdentity =
    ownerDisplayName && ownerEmail && ownerDisplayName.toLowerCase() !== ownerEmail.toLowerCase()
      ? `${ownerDisplayName} (${ownerEmail})`
      : ownerName;
  const ownerLabel = artifact.role === 'owner' ? 'You' : ownerDisplayName || ownerEmail || 'Owner';
  const ownerTooltip =
    ownerDisplayName || ownerEmail
      ? artifact.role === 'owner'
        ? `Owner: You (${ownerIdentity})`
        : `Owner: ${ownerIdentity}`
      : artifact.role === 'owner'
        ? 'Owner: You'
        : 'Owner';
  const folderId = artifact.folder_id ?? null;
  const hasStatusOverlay = Boolean(
    reviewable ||
      artifact.is_template ||
      artifact.public ||
      artifact.expires_at ||
      artifact.legal_hold ||
      (artifact.role && artifact.role !== 'owner') ||
      artifact.forked_from,
  );

  return (
    <li
      draggable={canDrag}
      onMouseEnter={preloadArtifactPage}
      onFocus={preloadArtifactPage}
      onPointerMove={updateSpotlightCoords}
      onDragStart={(event) => {
        if (!canDrag) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData(ARTIFACT_DRAG_MIME, artifact.slug);
        event.dataTransfer.setData('text/plain', `artifact:${artifact.slug}`);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart(artifact);
      }}
      onDragEnd={onDragEnd}
      data-testid={`artifact-card-${artifact.slug}`}
      className={`filecard curio-lift ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''} ${
        isDragging ? 'is-dragging' : ''
      }`}
    >
      {hasStatusOverlay ? (
        <div className="filecard-overlay-badges">
          {reviewable ? (
            <Link
              to={`/a/${artifact.slug}?proposals=1`}
              className="filecard-status"
              aria-label={`Review ${artifact.open_proposals} ${
                artifact.open_proposals === 1 ? 'proposal' : 'proposals'
              }`}
            >
              <StatusPill state="review" />
            </Link>
          ) : null}
          {artifact.is_template ? (
            <span data-testid="artifact-template-badge">
              {artifact.template_visibility === 'workspace' ? 'Workspace template' : 'Template'}
              {artifact.template_category ? ` · ${artifact.template_category}` : ''}
            </span>
          ) : null}
          {artifact.public ? <span className="badge-warning">Public</span> : null}
          {artifact.expires_at ? (
            <span data-testid="artifact-expiry-badge" className="badge-warning">
              Expires {new Date(artifact.expires_at).toLocaleDateString()}
            </span>
          ) : null}
          {artifact.legal_hold ? <span className="badge-danger">Legal hold</span> : null}
          {artifact.role && artifact.role !== 'owner' ? <span>Shared</span> : null}
          {artifact.forked_from ? <span>Fork</span> : null}
        </div>
      ) : null}

      <Link
        to={`/a/${artifact.slug}`}
        title={artifact.title}
        aria-label={artifact.title}
        draggable={false}
        className="filecard-link"
        {...coverPress}
        onClick={(event) => {
          coverPress.onClick(event);
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          onOpenArtifact(artifact.slug);
        }}
        onPointerDown={(event) => {
          coverPress.onPointerDown(event);
          warmArtifactOnPointerDown(event, artifact.slug);
        }}
      >
        <div style={isHeroTransition ? { viewTransitionName: 'curio-artifact-hero' } : undefined}>
          <ArtifactArtwork artifact={artifact} eager={eager} />
        </div>
        <span
          className="filecard-name"
          style={isHeroTransition ? { viewTransitionName: 'curio-artifact-title' } : undefined}
        >
          {artifact.title}
        </span>
      </Link>

      <div className="filecard-meta-row">
        <div className="filecard-meta-left" title={`${typeLabel} · v${artifact.current_version} · ${ownerLabel}`}>
          <span className="filecard-type-pill" data-testid="artifact-type-badge">
            {typeLabel}
          </span>
          <span className="meta filecard-sub">
            v{artifact.current_version} · {formatRelative(artifact.updated_at)}
          </span>
        </div>

        <div className="filecard-meta-right">
          <span
            className="filecard-owner"
            role="img"
            aria-label={ownerTooltip}
            title={ownerTooltip}
            data-testid="artifact-owner-badge"
          >
            <Avatar name={ownerName} email={ownerEmail || null} size={18} title={ownerTooltip} />
          </span>

          {folderId && folderPath ? (
            <button
              type="button"
              onClick={() => onOpenFolder(folderId)}
              title={`In folder: ${folderPath}`}
              data-testid="artifact-folder-badge"
              className="filecard-folder-pill"
            >
              <Folder aria-hidden="true" />
              <span>{folderPath}</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => {
              void onToggleStar(artifact);
            }}
            aria-pressed={Boolean(artifact.starred)}
            aria-label={artifact.starred ? `Unstar ${artifact.title}` : `Star ${artifact.title}`}
            data-touch-target
            className="file-star filecard-star curio-star-host"
          >
            <Star
              aria-hidden="true"
              className={starBursting ? 'curio-star-pop' : undefined}
              fill={artifact.starred ? 'currentColor' : 'none'}
            />
            <StarBurst active={starBursting} />
          </button>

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
});

/* ------------------------------------------------------------------ */
/* List view: compact design rows with thumbnails                      */
/* ------------------------------------------------------------------ */

const ArtifactList = memo(function ArtifactList({
  items,
  folderPathById,
  onOpenFolder,
  selectedSlugs,
  onToggleSelect,
  onSelectAll,
  onToggleStar,
  starBurstSlug,
  onOpenArtifact,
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
  selectedSlugs: Set<string>;
  onToggleSelect: (slug: string) => void;
  onSelectAll: (selectAll: boolean) => void;
  onToggleStar: (artifact: ArtifactSummary) => void;
  starBurstSlug: string | null;
  onOpenArtifact: (slug: string) => void;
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
    <div data-testid="gallery-table">
      <div className="listbar">
        <label className="listbar-select">
          <input
            ref={headerRef}
            type="checkbox"
            checked={allSelected}
            onChange={(event) => onSelectAll(event.target.checked)}
            aria-label="Select all artifacts"
            className="min-h-[22px] min-w-[22px]"
          />
          <span>All</span>
        </label>
        <span className="meta listbar-meta">{items.length} shown</span>
      </div>
      <ul className="curio-gallery-rows">
        {items.map((artifact, index) => {
          const canDrag = artifact.role === 'owner';
          const dragging = activeDrag?.kind === 'artifact' && activeDrag.slug === artifact.slug;
          const folderPath = artifact.folder_id ? folderPathById.get(artifact.folder_id) ?? null : null;
          const folderId = artifact.folder_id ?? null;
          const reviewable =
            Boolean(artifact.open_proposals) && ['owner', 'co_owner', 'editor'].includes(artifact.role ?? '');
          return (
            <li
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
              className={`fileRow ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''} ${
                dragging ? 'is-dragging' : ''
              }`}
            >
              <input
                type="checkbox"
                checked={selectedSlugs.has(artifact.slug)}
                onChange={() => onToggleSelect(artifact.slug)}
                aria-label={`Select ${artifact.title}`}
                className="fileRow-check"
              />
              <Link
                to={`/a/${artifact.slug}`}
                aria-hidden="true"
                tabIndex={-1}
                draggable={false}
                onMouseEnter={preloadArtifactPage}
                onPointerDown={(event) => warmArtifactOnPointerDown(event, artifact.slug)}
                className="fileRow-thumb"
              >
                <ArtifactArtwork artifact={artifact} eager={index < 6} />
              </Link>
              <div className="fileRow-main">
                <Link
                  to={`/a/${artifact.slug}`}
                  title={artifact.title}
                  aria-label={artifact.title}
                  onMouseEnter={preloadArtifactPage}
                  onFocus={preloadArtifactPage}
                  onPointerDown={(event) => warmArtifactOnPointerDown(event, artifact.slug)}
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenArtifact(artifact.slug);
                  }}
                  className="fileRow-name"
                >
                  {artifact.title}
                </Link>
                <p className="fileRow-sub">
                  {TYPE_LABELS[artifact.type] ?? artifact.type} · v{artifact.current_version} ·{' '}
                  {formatRelative(artifact.updated_at)}
                  {folderPath ? (
                    <button
                      type="button"
                      onClick={() => onOpenFolder(folderId)}
                      title={`In folder: ${folderPath}`}
                      data-testid="artifact-folder-badge"
                      className="artifact-folder-badge inline-flex items-center gap-1 text-[var(--color-ink-soft)] hover:underline"
                    >
                      <Folder className="h-3 w-3" aria-hidden="true" />
                      {folderPath}
                    </button>
                  ) : null}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  void onToggleStar(artifact);
                }}
                aria-pressed={Boolean(artifact.starred)}
                aria-label={artifact.starred ? `Unstar ${artifact.title}` : `Star ${artifact.title}`}
                data-touch-target
                className="file-star fileRow-star curio-star-host"
              >
                <Star
                  aria-hidden="true"
                  className={starBurstSlug === artifact.slug ? 'curio-star-pop' : undefined}
                  fill={artifact.starred ? 'currentColor' : 'none'}
                />
                <StarBurst active={starBurstSlug === artifact.slug} />
              </button>
              {reviewable ? (
                <Link
                  to={`/a/${artifact.slug}?proposals=1`}
                  className="fileRow-status"
                  aria-label={`Review ${artifact.open_proposals} ${
                    artifact.open_proposals === 1 ? 'proposal' : 'proposals'
                  }`}
                >
                  <StatusPill state="review" />
                </Link>
              ) : (
                <ChevronRight className="fileRow-chevron" aria-hidden="true" />
              )}
              <RowActions
                artifact={artifact}
                moveTargets={moveTargets}
                onMoveToFolder={onMoveToFolder}
                onDelete={onDelete}
                onDuplicate={onDuplicate}
                onSaveAsTemplate={onSaveAsTemplate}
                fileTarget={fileTarget}
                onFile={onFile}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
});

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

const RowActions = memo(function RowActions({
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
  onDuplicate: (slug: string) => void;
  onSaveAsTemplate: (artifact: ArtifactSummary) => void;
  fileTarget: FolderView | null;
  onFile: (slug: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isOwner = artifact.role === 'owner';
  return (
    <DropdownMenu.Root {...(open !== undefined && onOpenChange ? { open, onOpenChange } : {})}>
      <DropdownMenu.Trigger
        className="row-actions-trigger grid place-items-center"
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
          className="curio-overlay-shadow curio-spring-pop z-50 min-w-44 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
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
            <DropdownMenu.Item onSelect={() => onDuplicate(artifact.slug)} className={MENU_ITEM_CLASS}>
              Duplicate
            </DropdownMenu.Item>
          ) : null}
          {!artifact.forking_disabled || isOwner ? (
            <DropdownMenu.Item
              onSelect={() => onSaveAsTemplate(artifact)}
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
                // Keep the submenu anchored when the pointer leaves the trigger towards the
                // submenu; otherwise Radix focuses the parent menu and the submenu closes
                // before a submenu item can be clicked.
                onPointerLeave={(event) => event.preventDefault()}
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
            <DropdownMenu.Item onSelect={() => onFile(artifact.slug)} className={MENU_ITEM_CLASS}>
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
});

/* ------------------------------------------------------------------ */
/* Bulk action bar (UI-UX U4).                                         */
/* ------------------------------------------------------------------ */

function BulkActionBar({
  count,
  closing = false,
  moveTargets,
  busy,
  tagDraft,
  onTagDraft,
  onMoveToFolder,
  onAddTag,
  onClear,
}: {
  count: number;
  closing?: boolean;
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
      className="curio-bulk-dock curio-overlay-shadow sticky bottom-3 z-20 flex flex-wrap items-center gap-2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-3 text-sm"
      data-testid="bulk-action-bar"
      data-closing={closing ? 'true' : undefined}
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
        size="sm"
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
        className="curio-control-sm w-24 border border-[var(--color-line)] px-2 py-1 text-xs"
      />
      <button
        type="button"
        disabled={busy || tagDraft.trim().length === 0}
        onClick={onAddTag}
        className="curio-control-sm inline-flex items-center border border-[var(--color-line)] px-2 py-1 text-xs hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
      >
        Add tag
      </button>
      <button
        type="button"
        onClick={onClear}
        className="curio-control-sm ml-auto inline-flex items-center border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
      >
        Clear selection
      </button>
    </div>
  );
}

