import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileDown,
  FolderInput,
  GitFork,
  GitPullRequest,
  History,
  Info,
  LayoutTemplate,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  MonitorCheck,
  Pencil,
  RefreshCw,
  Share2,
  SquareDashedMousePointer,
  Star,
  Tag,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CommentAnchorView,
  type EditProposalSummary,
  type ExportFormat,
  type FolderView,
  type MeResponse,
  type PendingEditRequestView,
  type VersionView,
} from '../lib/api';
import type { PdfExportOptions } from '@curio/shared/export';
import type { SandboxSnapshot } from '../lib/bridge';
import {
  applyRefreshStatusEvent,
  reconcileRefreshSchedule,
} from '../lib/refresh';
import { RefreshFreshness } from '../components/RefreshFreshness';
import { BrowserChecks, useBrowserChecksView } from '../components/BrowserChecks';
import { checkStatusLabel } from '../lib/browserChecks';
import { deriveAnchor, describeAnchor, isRegionAnchor, jumpToAnchor } from '../lib/anchors';
import { ViewerSwitch, type ExcalidrawRegionBridge } from '../components/viewers';
import type { SandboxRegionBridge } from '../components/SandboxFrame';
import { RegionAnnotationLayer } from '../components/RegionAnnotationLayer';
import { jumpToRegionAnchor } from '../lib/regionAdapters';
import { useArtifactHeader, useSideRail } from '../components/Layout';
import { ToolbarButton, ToolbarMenuEntry, ToolbarMenuTrigger } from '../components/ArtifactToolbar';
import { HistoryPane } from '../components/HistoryPane';
import { SegmentedSwitch, StatusPill } from '../components/ui';
import { StarBurst } from '../components/ui/MotionPrimitives';
import { prefersReducedMotion, startAppViewTransition, useHeroTransitionSlug } from '../lib/motion';
import { hasUnansweredCommentActivity, readerFillMode } from './artifact/reader';
import { jsonDraftError } from '../components/viewers/DocViewers';
import { RawSourceEditor } from '../components/editors/RawSourceEditor';
import './artifact/workspace.css';
import { useCommands, type CommandAction } from '../components/CommandPalette';
import { useToast } from '../components/ToastProvider';
import { useAnnounce } from '../components/LiveAnnouncer';
import { ErrorPage } from '../components/ErrorPage';
import { ExpiredVersionPage } from '../components/ExpiredVersionPage';
import { CurioSelect, type CurioSelectOption } from '../components/CurioSelect';
import { isTypingTarget } from '../lib/keyboard';
import { continueInAgentPrompt, copyToClipboard } from '../lib/handoff';
import { parseReviewTarget } from '../lib/reviewTargets';
import { readArtifactLink, replaceSearchParams, writeArtifactLink, type ArtifactLinkView } from '../lib/deepLinks';
import { useAdaptiveEdge } from '../lib/useAdaptiveEdge';
import { useDialogFocusRestore } from '../lib/workspaceFocus';
import { isSandboxViewer } from '../lib/viewerLoad';
import { useViewerRefs } from './artifact/viewerRefs';
import { useViewerDocument } from './artifact/useViewerDocument';
import { useEditorSession } from './artifact/useEditorSession';
import { useArtifactHistory } from './artifact/useArtifactHistory';
import { useArtifactComments } from './artifact/useArtifactComments';
import { useViewerLoader } from './artifact/useViewerLoader';
import { useArtifactEditorActions } from './artifact/useArtifactEditorActions';
import { useArtifactLiveEvents } from './artifact/useArtifactLiveEvents';

// Closed-by-default drawers, dialogs, and secondary panes stay out of ArtifactPage's initial chunk.
const CommentRail = lazy(() =>
  import('../components/CommentRail').then((m) => ({ default: m.CommentRail })),
);
const ShareDialog = lazy(() =>
  import('../components/ShareDialog').then((m) => ({ default: m.ShareDialog })),
);
const SplitPane = lazy(() =>
  import('../components/SplitPane').then((m) => ({ default: m.SplitPane })),
);
const InspectDrawer = lazy(() =>
  import('../components/InspectDrawer').then((m) => ({ default: m.InspectDrawer })),
);
const MaxVersionsDialog = lazy(() =>
  import('../components/MaxVersionsDialog').then((m) => ({ default: m.MaxVersionsDialog })),
);
const SaveAsTemplateDialog = lazy(() =>
  import('../components/SaveAsTemplateDialog').then((m) => ({ default: m.SaveAsTemplateDialog })),
);
const ProposalsDrawer = lazy(() =>
  import('../components/ProposalsDrawer').then((m) => ({ default: m.ProposalsDrawer })),
);
const ActivityDrawer = lazy(() =>
  import('../components/ActivityDrawer').then((m) => ({ default: m.ActivityDrawer })),
);

export interface ArtifactPageProps {
  me: MeResponse | null;
}

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

/** Types that open a live Yjs room (ED-2). */
/** Edited in place with the source editor (Gist card / notepad), saved like CSV drafts. */
const SOURCE_EDIT_TYPES = new Set(['application/vnd.curio.code', 'application/json', 'text/plain']);

const COLLAB_TYPES = new Set([
  'text/markdown',
  'application/vnd.curio.slides',
  'application/vnd.excalidraw+json',
]);

/** Types whose PDF/PNG exports are captured from the live sandboxed preview (EX-2). */
const SNAPSHOT_EXPORT_TYPES = new Set(['application/vnd.curio.react', 'text/html']);

/** Keeps a crashing viewer from blanking the artifact shell; resets on artifact/version changes. */
class ViewerErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { hasError: boolean }> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: { resetKey: string }): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  override componentDidCatch(_error: Error): void {
    // The fallback below keeps the artifact shell and toolbar usable.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div role="alert" data-testid="viewer-error" className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-4 text-sm text-[var(--color-danger)]">
          <p className="font-medium">This viewer crashed.</p>
          <p className="mt-1 text-xs">The rest of the artifact page is still available.</p>
          <button
            type="button"
            data-testid="viewer-retry"
            onClick={() => this.setState({ hasError: false })}
            className="mt-3 border border-[var(--color-danger)] px-3 py-1.5 text-xs font-medium"
          >
            Retry viewer
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Export menu presets for the visual-fidelity PDF layout (EX-2). */
type PdfPreset = 'auto' | 'continuous' | 'a4-portrait' | 'a4-landscape' | 'letter-portrait' | 'letter-landscape';

/** Map a menu preset onto the worker's `pdf` options. `auto` lets the worker pick screen media
 * plus a continuous desktop-width page for React/HTML snapshots and A4 print pagination otherwise. */
function presetToPdfOptions(preset: PdfPreset): PdfExportOptions {
  switch (preset) {
    case 'continuous':
      return { layout: 'continuous' };
    case 'a4-portrait':
      return { layout: 'paginated', page_size: 'A4', orientation: 'portrait' };
    case 'a4-landscape':
      return { layout: 'paginated', page_size: 'A4', orientation: 'landscape' };
    case 'letter-portrait':
      return { layout: 'paginated', page_size: 'Letter', orientation: 'portrait' };
    case 'letter-landscape':
      return { layout: 'paginated', page_size: 'Letter', orientation: 'landscape' };
    default:
      return { layout: 'auto' };
  }
}

/** `auto` means something different for a captured React/HTML page than for a document. */
function pdfPresetOptions(version: VersionView): CurioSelectOption[] {
  const autoLabel = SNAPSHOT_EXPORT_TYPES.has(version.type)
    ? 'Auto (Full design)'
    : 'Auto (A4 paginated)';
  return [
    { value: 'auto', label: autoLabel },
    { value: 'continuous', label: 'Continuous (desktop width)' },
    { value: 'a4-portrait', label: 'A4 portrait' },
    { value: 'a4-landscape', label: 'A4 landscape' },
    { value: 'letter-portrait', label: 'Letter portrait' },
    { value: 'letter-landscape', label: 'Letter landscape' },
  ];
}

/** Stable per-user cursor color for presence (ED-2). */
function presenceColor(name: string): string {
  const palette = ['#2563eb', '#db2777', '#16a34a', '#d97706', '#7c3aed', '#0891b2'];
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) hash = (hash * 31 + name.charCodeAt(index)) % 9973;
  return palette[hash % palette.length] ?? palette[0]!;
}

export function ArtifactPage({ me }: ArtifactPageProps) {
  const params = useParams<{ slug: string; version?: string }>();
  const navigate = useNavigate();
  const slug = params.slug ?? '';
  const requestedVersion = params.version ? Number(params.version) : undefined;
  const [searchParams, setSearchParams] = useSearchParams();
  const artifactHeader = useArtifactHeader();
  /* UI-UX U5: unified toasts + polite announcements replace inline notice text. */
  const toast = useToast();
  const announce = useAnnounce();
  /* Viewer state is split across focused hooks: the document owns what a descriptor paints,
     the editor session owns the local draft, history owns the version list and live badge,
     comments owns the paged thread plus exact-link resolution, and the loader owns every
     request gate. Shared refs let a late reply be judged against the current slug, draft, and
     board queue rather than the render its request started in. */
  const refs = useViewerRefs(slug);
  const doc = useViewerDocument(refs);
  const {
    artifact,
    setArtifact,
    version,
    viewerDoc,
    viewerFiles,
    refreshSchedule,
    setRefreshSchedule,
    folders,
    error,
    setError,
  } = doc;
  const editor = useEditorSession();
  const {
    editing,
    draft,
    setDraft,
    saveState,
    conflict,
    rawOpen,
    unsavedDialogOpen,
    setUnsavedDialogOpen,
    snapshotState,
    tagDraft,
    setTagDraft,
  } = editor;
  const history = useArtifactHistory();
  const { versions, liveVersion } = history;
  const [revoked, setRevoked] = useState(false);
  /* UI-UX U2: comments live in the app's side rail (inline aside on lg+, drawer below),
     hidden by default until opened from the toolbar Comments button, `c`, or `?comment=`. */
  const sideRail = useSideRail();
  const [paneTab, setPaneTab] = useState<'comments' | 'history'>('comments');
  const paneOpen = sideRail !== null && sideRail.isOpen && sideRail.owner === 'artifact:comments';
  const commentsOpen = paneOpen && paneTab === 'comments';

  /** Select a tab, opening the shared right pane if the reader had closed it. */
  const showPane = useCallback(
    (tab: 'comments' | 'history'): void => {
      setPaneTab(tab);
      sideRail?.open(tab === 'comments' ? 'Comments' : 'History', 'artifact:comments');
    },
    [sideRail],
  );
  const showPaneRef = useRef(showPane);
  showPaneRef.current = showPane;
  /** Slug whose link has been applied; the URL is only written for that artifact afterwards. */
  const linkSlugRef = useRef<string | null>(null);
  /** `?source=1` waits for the version to load (the split pane needs its source). */
  const pendingSourceLinkRef = useRef(false);
  const pendingEditFocus = useDialogFocusRestore('[data-testid="artifact-actions-menu"]');
  const unsavedEditsFocus = useDialogFocusRestore('[data-testid="artifact-actions-menu"]');
  const deleteArtifactFocus = useDialogFocusRestore('[data-testid="artifact-actions-menu"]');
  /** Export object URLs are revoked on a timer; clear any pending timer on unmount. */
  const exportRevokeTimersRef = useRef<number[]>([]);
  useEffect(() => {
    return () => {
      for (const timer of exportRevokeTimersRef.current) window.clearTimeout(timer);
      exportRevokeTimersRef.current = [];
    };
  }, []);
  const toggleComments = useCallback((): void => {
    if (commentsOpen) sideRail?.close();
    else showPane('comments');
  }, [commentsOpen, showPane, sideRail]);
  /* Exact review links: `?comment=<id>` reveals that comment, `?proposal=<id>` shows that diff. */
  const reviewTarget = useMemo(() => parseReviewTarget(searchParams), [searchParams]);
  const commentsState = useArtifactComments({
    artifact,
    revoked,
    reviewTarget,
    commentsOpen,
    openComments: () => sideRail?.open('Comments', 'artifact:comments'),
    openProposals: () => setProposalsOpen(true),
    activeSlugRef: refs.activeSlugRef,
    toast,
  });
  const {
    allComments,
    focusCommentId,
    setFocusCommentId,
    proposalTargetId,
    setProposalTargetId,
    refreshCommentsOnly,
  } = commentsState;
  const [shareOpen, setShareOpen] = useState(false);
  /* M24: staged proposals drawer (also reachable via ?proposals=1 from agents). */
  /* M24: staged proposals drawer (also reachable via ?proposals=1 from agents). */
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalCount, setProposalCount] = useState(0);
  const [openProposals, setOpenProposals] = useState<EditProposalSummary[]>([]);
  const [canPropose, setCanPropose] = useState(false);
  const [canReview, setCanReview] = useState(false);
  /* M25: unified activity timeline drawer. */
  const [activityOpen, setActivityOpen] = useState(false);
  /* M28: living dashboard refresh state. */
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNowTick, setRefreshNowTick] = useState<number>(() => Date.now());
  const [proposeIntent, setProposeIntent] = useState(false);
  /* Deep links (lib/deepLinks): `?view=` (review/share/checks/activity, plus the legacy
     `?share=1` / `?proposals=1`), `?pane=`, `?focus=1` and `?source=1` restore the reader's state
     on load, and the URL follows the reader afterwards (replacing history). */
  /* UI-UX U5: Focus / full-screen mode and the Inspect drawer. */
  const [focusOverride, setFocusMode] = useState<boolean | null>(null);
  const [savingFocusDefault, setSavingFocusDefault] = useState(false);
  const focusMode = focusOverride ?? (artifact?.focus_mode_default === true);
  // The viewer's override lasts only for this open artifact version, not for the next visit.
  // A `?focus=1` link keeps Focus on for the version it opens (lib/deepLinks).
  useEffect(
    () => setFocusMode(readArtifactLink(new URLSearchParams(window.location.search)).focus ? true : null),
    [slug, requestedVersion],
  );
  const [inspectOpen, setInspectOpen] = useState(false);
  const [maxVersionsOpen, setMaxVersionsOpen] = useState(false);
  const [saveAsTemplateOpen, setSaveAsTemplateOpen] = useState(false);
  const [showDetailsBar, setShowDetailsBar] = useState(false);
  /* Browser checks (desktop + mobile previews in the reviewer's browser) replace the preview while open. */
  const [checksOpen, setChecksOpen] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletePermanent, setDeletePermanent] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [selectedElementIds, setSelectedElementIds] = useState<string[]>([]);
  const handleSelectionChange = useCallback((ids: string[]) => {
    setSelectedElementIds((previous) =>
      previous.length === ids.length && previous.every((id, index) => id === ids[index]) ? previous : ids,
    );
  }, []);
  const [pendingOpen, setPendingOpen] = useState(false);
  const [pendingRequests, setPendingRequests] = useState<PendingEditRequestView[]>([]);
  const [pendingAnchor, setPendingAnchor] = useState<CommentAnchorView | null>(null);
  const [pendingTargetFile, setPendingTargetFile] = useState<string>('');
  const [pendingInstruction, setPendingInstruction] = useState('');
  const [exportFormat, setExportFormat] = useState<ExportFormat>('pdf');
  const [pdfPreset, setPdfPreset] = useState<PdfPreset>('auto');
  const [exportState, setExportState] = useState<'idle' | 'running'>('idle');
  // Default CSV artifacts directly to native CSV export (`raw`) without extra viewer chrome.
  useEffect(() => {
    if (!version?.type) return;
    setExportFormat(version.type === 'text/csv' ? 'raw' : 'pdf');
  }, [slug, version?.type]);
  // EX-2: the sandboxed HTML/React frame registers its snapshot capturer here once connected.
  const snapshotCapturerRef = useRef<(() => Promise<SandboxSnapshot>) | null>(null);
  const handleRegisterSnapshot = useCallback((capture: (() => Promise<SandboxSnapshot>) | null) => {
    snapshotCapturerRef.current = capture;
  }, []);
  const [sandboxRegionBridge, setSandboxRegionBridge] = useState<SandboxRegionBridge | null>(null);
  const [excalidrawRegionBridge, setExcalidrawRegionBridge] = useState<ExcalidrawRegionBridge | null>(null);
  const [annotateMode, setAnnotateMode] = useState(false);
  // Null tracks `commentsOpen`; clicking the eye-toggle overrides visibility in either direction.
  const [annotationsOverride, setAnnotationsOverride] = useState<boolean | null>(null);
  const [hoveredCommentId, setHoveredCommentId] = useState<string | null>(null);
  const [flashingCommentId, setFlashingCommentId] = useState<string | null>(null);
  const flashRegionTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (flashRegionTimerRef.current !== null) window.clearTimeout(flashRegionTimerRef.current);
    };
  }, []);
  const flashRegionComment = useCallback((commentId: string): void => {
    if (flashRegionTimerRef.current !== null) window.clearTimeout(flashRegionTimerRef.current);
    setFlashingCommentId(commentId);
    flashRegionTimerRef.current = window.setTimeout(() => {
      flashRegionTimerRef.current = null;
      setFlashingCommentId(null);
    }, 1650);
  }, []);
  const prevCommentsOpenRef = useRef(commentsOpen);
  useEffect(() => {
    if (prevCommentsOpenRef.current !== commentsOpen) {
      prevCommentsOpenRef.current = commentsOpen;
      setAnnotationsOverride(null);
    }
  }, [commentsOpen]);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  // Selections collapse when focus moves to a composer button or textarea, so the last
  // live selection is remembered and reused as the comment anchor (CO-2).
  const lastAnchorRef = useRef<CommentAnchorView | null>(null);
  const iframeSelectionRef = useRef<string>('');
  const handleSandboxSelection = useCallback((quote: string) => {
    iframeSelectionRef.current = quote;
    if (quote.length > 0) {
      lastAnchorRef.current = { kind: 'markdown_range', quote };
    }
  }, []);

  // Editors can edit directly by default unless the artifact requires proposals (owner & co-owner always edit directly).
  const canEdit = useMemo(
    () =>
      artifact?.role === 'owner' ||
      artifact?.role === 'co_owner' ||
      (artifact?.role === 'editor' && !artifact?.agent_proposal_lock),
    [artifact?.role, artifact?.agent_proposal_lock],
  );
  const canInvite = Boolean(artifact?.owned || artifact?.can_invite);
  const canTag = useMemo(
    () =>
      artifact?.role === 'contributor' ||
      artifact?.role === 'editor' ||
      artifact?.role === 'co_owner' ||
      artifact?.role === 'owner',
    [artifact?.role],
  );
  const canComment = useMemo(
    () =>
      !artifact?.public &&
      (artifact?.role === 'contributor' ||
        artifact?.role === 'editor' ||
        artifact?.role === 'co_owner' ||
        artifact?.role === 'owner'),
    [artifact?.public, artifact?.role],
  );
  // Cancelling an agent run is the 🚫 reaction (HL-2): the server only accepts it from the
  // artifact's owners/editors or from the author of the comment that started the run, so the
  // UI offers it to the same people. Read-only viewers and non-author contributors never see it.
  const canCancelAnyRun = Boolean(
    artifact &&
      !artifact.public &&
      (artifact.owned || artifact.role === 'owner' || artifact.role === 'editor'),
  );

  const loadProposalCount = useCallback(async (): Promise<void> => {
    if (!slug) return;
    try {
      const result = await api.proposals(slug, 'open');
      setProposalCount(result.proposals.length);
      setOpenProposals(result.proposals);
      setCanPropose(result.can_propose);
      setCanReview(result.can_review === true);
    } catch {
      // Viewers without read access (or anonymous public-link visitors) have no proposals.
      setProposalCount(0);
      setOpenProposals([]);
      setCanPropose(false);
      setCanReview(false);
    }
  }, [slug]);

  const isBoard = version?.type === 'application/vnd.curio.board+json';
  const isHistoricalVersion = Boolean(
    requestedVersion !== undefined && version && artifact && version.version !== artifact.current_version,
  );
  const isCollab = Boolean(version && COLLAB_TYPES.has(version.type));
  refs.isBoardRef.current = isBoard;
  refs.isHistoricalVersionRef.current = isHistoricalVersion;

  // Browser checks apply to the two sandboxed types and to people with a role on the artifact:
  // anonymous public-link viewers never fetch or see review findings (AC-8).
  const checksType = Boolean(version && SNAPSHOT_EXPORT_TYPES.has(version.type));
  const checksAvailable = Boolean(artifact && version && checksType && artifact.role !== null);
  const browserChecks = useBrowserChecksView(slug, version?.version ?? null, checksAvailable);

  const loader = useViewerLoader({
    slug,
    requestedVersion,
    userKey: me?.user?.id ?? me?.user?.email ?? null,
    revoked,
    refs,
    doc,
    editor,
    history,
    comments: commentsState,
    toast,
    setTagDraft,
    onLoadProposals: loadProposalCount,
  });
  const { load, setEditing, invalidateViewerReads, sourceLoading } = loader;

  const editorActions = useArtifactEditorActions({
    slug,
    me,
    refs,
    doc,
    editor,
    history,
    loader,
    canEdit,
    isCollab,
    isBoard,
    isHistoricalVersion,
    navigate,
    toast,
    announce,
  });
  const {
    hasUnsavedChanges,
    exitEditMode,
    performExitEditMode,
    clearPendingNavigation,
    toggleRawSource,
    save,
    saveNamedVersion,
    saveBoardInstant,
    reloadToLatest,
    refreshAfterReconnect,
  } = editorActions;

  const canSubscribeEvents = Boolean(!error && (me?.authenticated || artifact?.public));
  const { agentProgress, preview: livePreview } = useArtifactLiveEvents({
    slug,
    enabled: canSubscribeEvents,
    previewVersion: isCollab && me?.authenticated && artifact?.role && artifact.slug === slug &&
      requestedVersion === undefined && !error && !revoked
      ? version?.version ?? null : null,
    refs,
    setLiveVersion: history.setLiveVersion,
    refreshComments: refreshCommentsOnly,
    onRefreshStatus: (event) => {
      setRefreshSchedule((current) => applyRefreshStatusEvent(current, event));
      setRefreshNowTick(Date.now());
    },
    onProposalsChanged: () => void loadProposalCount(),
    onAccessRevoked: () => {
      invalidateViewerReads();
      setError({ status: 403, message: 'Your access to this artifact was revoked.' });
    },
    onArtifactDeleted: () => {
      invalidateViewerReads();
      setError({ status: 404, message: 'This artifact was deleted.' });
    },
    onReconnected: refreshAfterReconnect,
    announce,
  });
  // Editing/raw-pane toggles hide the in-progress preview without rebuilding the SSE/preview poll.
  const preview = editing || rawOpen ? null : livePreview;

  // Heavy derived render state stays memoized before the early error/loading returns so hook
  // order is stable and typing in a large JSON draft does not rewalk trees or reparse source.
  const deferredDraft = useDeferredValue(draft);
  const draftJsonError = useMemo(() => {
    if (version?.type !== 'application/json' || (!editing && !rawOpen)) return null;
    if (deferredDraft === (version.content ?? '')) return null;
    return jsonDraftError(deferredDraft);
  }, [version?.type, version?.content, editing, rawOpen, deferredDraft]);
  const folderOptions = useMemo(() => {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const pathFor = (folder: FolderView): string => {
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
      return parts.join(' / ');
    };
    return folders
      .map((folder) => ({ id: folder.id, label: pathFor(folder) }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  }, [folders]);
  const openCommentsCount = useMemo(
    () => allComments.filter((comment) => comment.resolved_at === null).length,
    [allComments],
  );
  const needsCommentReply = useMemo(
    () => hasUnansweredCommentActivity(allComments, me?.user?.email),
    [allComments, me?.user?.email],
  );
  const historyPrompt = useMemo(() => {
    if (!artifact || !version) return '';
    return continueInAgentPrompt({
      slug: artifact.slug,
      url: `${window.location.origin}/a/${artifact.slug}`,
      version: version.version,
    });
  }, [artifact, version]);

  // Page-owned state resets on navigation. The loader separately drops every viewer read and
  // clears the document, draft, history, and review targets, so an old dialog or selection can
  // never survive into the next artifact.
  const prevSlugRef = useRef<string>(slug);
  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    setRevoked(false);
    setPendingRequests([]);
    setPendingOpen(false);
    setPendingAnchor(null);
    setPendingTargetFile('');
    setPendingInstruction('');
    setProposalCount(0);
    setOpenProposals([]);
    setCanPropose(false);
    setCanReview(false);
    setProposalsOpen(false);
    setPaneTab('comments');
    setActivityOpen(false);
    setInspectOpen(false);
    setShareOpen(false);
    setMaxVersionsOpen(false);
    setSaveAsTemplateOpen(false);
    setDeleteConfirmOpen(false);
    setDeletePermanent(false);
    setShowDetailsBar(false);
    setSelectedElementIds([]);
    lastAnchorRef.current = null;
    iframeSelectionRef.current = '';
    setChecksOpen(false);
    setAnnotateMode(false);
    setAnnotationsOverride(null);
    setHoveredCommentId(null);
    setFlashingCommentId(null);
  }, [slug]);
  // Deep links: on first load and on every navigation (after the reset above), restore whatever
  // this artifact's link names. Permissions are applied when rendering (see `linkView`).
  useEffect(() => {
    if (linkSlugRef.current === slug) return;
    const link = readArtifactLink(new URLSearchParams(window.location.search));
    if (link.view === 'review') setProposalsOpen(true);
    else if (link.view === 'share') setShareOpen(true);
    else if (link.view === 'checks') setChecksOpen(true);
    else if (link.view === 'activity') setActivityOpen(true);
    if (link.pane) showPaneRef.current(link.pane);
    pendingSourceLinkRef.current = link.source;
    linkSlugRef.current = slug;
  }, [slug]);
  // Set when Escape/Exit leaves focus mode, so the toolbar can regain focus only once
  // the `curio-focus` class is gone (the toolbar is `display: none` until then).
  const restoreToolbarFocusRef = useRef(false);
  /* UI-UX U5: Focus mode toggles a class on <html>; CSS hides the app chrome and
     lets the artifact canvas fill the viewport. Esc restores everything. */
  useEffect(() => {
    document.documentElement.classList.toggle('curio-focus', focusMode);
    if (!focusMode && restoreToolbarFocusRef.current) {
      restoreToolbarFocusRef.current = false;
      // The class removal above has already made the toolbar visible, so the focus
      // call cannot land on a `display: none` element and silently do nothing.
      const target =
        document.querySelector<HTMLElement>('[data-artifact-toolbar] button, [data-artifact-toolbar] a') ??
        document.querySelector<HTMLElement>('#main-canvas');
      target?.focus();
    }
    return () => document.documentElement.classList.remove('curio-focus');
  }, [focusMode]);

  const exitFocusMode = useCallback((): void => {
    // Restoration happens in the effect above, after the chrome is rendered again.
    restoreToolbarFocusRef.current = true;
    setFocusMode(false);
  }, []);

  const canAnnotate = Boolean(canComment && !editing && !focusMode && !checksOpen && !proposalsOpen && !shareOpen);

  // Exit box-select mode whenever commenting is unavailable or another surface takes over.
  useEffect(() => {
    if (annotateMode && !canAnnotate) {
      setAnnotateMode(false);
    }
  }, [annotateMode, canAnnotate]);

  const toggleAnnotateMode = useCallback((): void => {
    if (!canAnnotate) return;
    setAnnotateMode((current) => !current);
  }, [canAnnotate]);

  const hasRegionComments = useMemo(
    () => allComments.some((comment) => comment.parent_id === null && comment.resolved_at === null && isRegionAnchor(comment.anchor)),
    [allComments],
  );

  const showAnnotations = Boolean(
    artifact &&
      !artifact.public &&
      !focusMode &&
      !editing &&
      !checksOpen &&
      !proposalsOpen &&
      !shareOpen &&
      (annotationsOverride ?? commentsOpen),
  );

  const toggleAnnotationsVisibility = useCallback((): void => {
    setAnnotationsOverride(!showAnnotations);
  }, [showAnnotations]);

  /* UI-UX U5 single-key shortcuts (f/c/a/i/e) — never while typing in a control. */
  const isEditableType = Boolean(
    version && (COLLAB_TYPES.has(version.type) || version.type === 'text/csv' || SOURCE_EDIT_TYPES.has(version.type)),
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const dialogOpen = document.querySelector('[role="dialog"]') !== null;
      if (dialogOpen && event.key !== 'Escape') return;
      switch (event.key) {
        case 'f':
          event.preventDefault();
          if (focusMode) exitFocusMode();
          else setFocusMode(true);
          break;
        case 'c':
          if (!artifact || artifact.public) return;
          event.preventDefault();
          toggleComments();
          break;
        case 'a':
          if (!canAnnotate) return;
          event.preventDefault();
          toggleAnnotateMode();
          break;
        case 'i':
          if (!version) return;
          event.preventDefault();
          setInspectOpen((current) => !current);
          break;
        case 'e':
          if (!canEdit || !isEditableType) return;
          event.preventDefault();
          if (editing) exitEditMode();
          else setEditing(true);
          break;
        case 'Escape':
          // Esc first dismisses open dialogs, then exits box-select mode, then focus mode.
          if (annotateMode && !dialogOpen) {
            event.preventDefault();
            setAnnotateMode(false);
          } else if (focusMode && !dialogOpen) {
            exitFocusMode();
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [artifact, version, toggleComments, canAnnotate, toggleAnnotateMode, annotateMode, canEdit, isEditableType, editing, focusMode, exitFocusMode, exitEditMode, setEditing]);

  /* Escape leaves an in-page Review/Share view, unless a dialog or menu inside it is open.
     Declared before the page's early returns so the hook order never changes. */
  useEffect(() => {
    if (!proposalsOpen && !shareOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A Radix popup (version picker, move-to-folder, role menu) owns Escape while it is open;
      // closing the whole in-page view under it would discard the draft it holds.
      if (event.target instanceof Element && event.target.closest('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      setProposalsOpen(false);
      setProposeIntent(false);
      setProposalTargetId(null);
      setShareOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [proposalsOpen, shareOpen, setProposalTargetId]);

  const hasRefreshSchedule = refreshSchedule !== null;
  useEffect(() => {
    if (!hasRefreshSchedule) return;
    setRefreshNowTick(Date.now());
    const timer = window.setInterval(() => setRefreshNowTick(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [hasRefreshSchedule]);

  /** M28: run the configured connector refresh on demand. */
  const runRefresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      const result = await api.runRefresh(slug);
      toast({ title: `Refreshed ${result.target_key}${result.version ? ` (v${result.version})` : ''}.`, tone: 'success' });
      announce('Dashboard data refreshed.');
      await load();
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Refresh failed.', tone: 'danger' });
      await load();
    } finally {
      setRefreshing(false);
    }
  };

  const changeFocusDefault = async (enabled: boolean): Promise<void> => {
    setSavingFocusDefault(true);
    try {
      const result = await api.setFocusModeDefault(slug, enabled);
      // Saving the default must not hide the controls on the owner's current visit.
      setFocusMode((current) => current ?? focusMode);
      setArtifact((current) => current ? { ...current, ...result } : current);
      toast({ title: enabled ? 'Artifact now opens in Focus mode.' : 'Artifact now opens in the standard view.' });
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not change the default view.', tone: 'danger' });
    } finally {
      setSavingFocusDefault(false);
    }
  };

  const heroTransitionSlug = useHeroTransitionSlug();
  const [starBurst, setStarBurst] = useState(false);
  const starBurstTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (starBurstTimerRef.current !== null) window.clearTimeout(starBurstTimerRef.current);
  }, []);

  const toggleStar = async (): Promise<void> => {
    if (!artifact) return;
    const nextStarred = !artifact.starred;
    if (nextStarred && !prefersReducedMotion()) {
      setStarBurst(true);
      if (starBurstTimerRef.current !== null) window.clearTimeout(starBurstTimerRef.current);
      starBurstTimerRef.current = window.setTimeout(() => setStarBurst(false), 460);
    }
    try {
      await api.star(artifact.slug, nextStarred);
      setArtifact({ ...artifact, starred: nextStarred });
    } catch {
      toast({ title: 'Could not update the star.', tone: 'danger' });
    }
  };

  const saveTags = async (): Promise<void> => {
    if (!artifact) return;
    const tags = tagDraft
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0);
    try {
      const result = await api.setTags(artifact.slug, tags);
      setArtifact({ ...artifact, tags: result.tags });
      setTagDraft(result.tags.join(', '));
      toast({ title: 'Tags saved.', tone: 'success' });
      announce('Tags saved.');
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not save tags.', tone: 'danger' });
    }
  };

  const fork = async (): Promise<void> => {
    if (!artifact) return;
    try {
      const result = await api.fork(artifact.slug);
      navigate(`/a/${result.slug}`);
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not fork this artifact.', tone: 'danger' });
    }
  };

  /** LC-7: copy an owned artifact (content plus uploaded assets) into a new artifact. */
  const duplicate = async (): Promise<void> => {
    if (!artifact) return;
    try {
      const result = await api.duplicateArtifact(artifact.slug);
      navigate(`/a/${result.slug}`);
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not duplicate this artifact.', tone: 'danger' });
    }
  };

  const moveToFolder = async (folderId: string): Promise<void> => {
    if (!artifact) return;
    try {
      await api.moveToFolder(artifact.slug, folderId || null);
      const folder = folders.find((candidate) => candidate.id === folderId);
      setArtifact({ ...artifact, folder_id: folderId || null });
      const message = folder ? `Filed into ${folder.name}.` : 'Moved out of its folder.';
      toast({ title: message, tone: 'success' });
      announce(message);
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not file this artifact.', tone: 'danger' });
    }
  };

  /** Anchor derived from the live selection right now (no fallback). */
  const liveAnchor = useCallback(
    (type: string | undefined, slideIndexHint?: number): CommentAnchorView | null => {
      if (!type) return null;
      if (type === 'text/html' || type === 'application/vnd.curio.react') {
        const quote = iframeSelectionRef.current.trim();
        return quote.length > 0 ? { kind: 'markdown_range', quote } : null;
      }
      const hash = window.location.hash.match(/^#slide-(\d+)$/);
      const slideIndex = slideIndexHint ?? (hash ? Number(hash[1]) : Number(window.__curioSlideIndex ?? 1));
      return deriveAnchor(viewerRef.current, { type, slideIndex, selectedElementIds });
    },
    [selectedElementIds],
  );

  /** Anchor for the viewer: live selection, else the most recent one before focus moved. */
  const currentAnchor = (type: string | undefined, slideIndexHint?: number): CommentAnchorView | null =>
    liveAnchor(type, slideIndexHint) ?? lastAnchorRef.current;

  useEffect(() => {
    let frame: number | null = null;
    const measure = (): void => {
      frame = null;
      const anchor = liveAnchor(version?.type);
      if (anchor) lastAnchorRef.current = anchor;
    };
    const onSelectionChange = (): void => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(measure);
    };
    const flushPending = (): void => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      measure();
    };
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', flushPending, true);
    document.addEventListener('mousedown', flushPending, true);
    document.addEventListener('mouseup', flushPending, true);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', flushPending, true);
      document.removeEventListener('mousedown', flushPending, true);
      document.removeEventListener('mouseup', flushPending, true);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [liveAnchor, version?.type]);

  const jump = (anchor: CommentAnchorView, commentId?: string): void => {
    if (isRegionAnchor(anchor) && version) {
      const ok = jumpToRegionAnchor(
        {
          type: version.type,
          canvasEl: viewerRef.current,
          sandboxBridge: sandboxRegionBridge,
          excalidrawBridge: excalidrawRegionBridge,
        },
        anchor,
      );
      if (commentId) flashRegionComment(commentId);
      if (!ok) {
        toast({ title: 'That region no longer matches this version of the artifact.', tone: 'warning' });
      }
      return;
    }
    if (
      (version?.type === 'text/html' || version?.type === 'application/vnd.curio.react') &&
      anchor.kind === 'markdown_range' &&
      typeof anchor.quote === 'string' &&
      anchor.quote.length > 0
    ) {
      window.dispatchEvent(new CustomEvent('curio:jump-sandbox', { detail: { quote: anchor.quote } }));
      return;
    }
    const ok = jumpToAnchor(viewerRef.current, anchor);
    if (!ok) {
      toast({ title: 'That anchor no longer matches this version of the artifact.', tone: 'warning' });
    }
  };

  const loadPending = useCallback(async (): Promise<void> => {
    try {
      const result = await api.pendingEdits(slug, 'open');
      setPendingRequests(result.requests);
    } catch {
      setPendingRequests([]);
    }
  }, [slug]);

  useEffect(() => {
    if (pendingOpen) void loadPending();
  }, [pendingOpen, loadPending]);

  const openPendingComposer = (): void => {
    setPendingOpen(true);
    setPendingAnchor(currentAnchor(version?.type));
    setPendingTargetFile('');
  };

  const submitPendingEdit = async (): Promise<void> => {
    const instruction = pendingInstruction.trim();
    if (!instruction) {
      toast({ title: 'Describe the change you want.', tone: 'warning' });
      return;
    }
    const selectionAnchor = pendingAnchor ?? currentAnchor(version?.type);
    const fallbackAnchor: CommentAnchorView =
      pendingTargetFile || version?.type === 'application/vnd.curio.react' || version?.type === 'text/html' || version?.type === 'application/vnd.curio.code'
        ? {
            kind: 'code_line',
            ...(pendingTargetFile ? { file: pendingTargetFile } : {}),
            startLine: 1,
          }
        : {
            kind: 'markdown_range',
            ...(artifact?.title ? { heading: artifact.title } : {}),
          };
    const anchor = selectionAnchor ?? fallbackAnchor;
    const excerpt =
      typeof anchor.quote === 'string' && anchor.quote.length > 0
        ? anchor.quote
        : pendingTargetFile
          ? pendingTargetFile
          : artifact?.title || describeAnchor(anchor);
    try {
      await api.createPendingEdit(slug, { anchor, excerpt, instruction });
      setPendingInstruction('');
      setPendingAnchor(null);
      setPendingTargetFile('');
      toast({ title: 'Edit request queued for the next agent.', tone: 'success' });
      announce('Edit request queued for the next agent.');
      await loadPending();
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not queue the edit request.', tone: 'danger' });
    }
  };

  const dismissPendingEdit = async (id: string): Promise<void> => {
    try {
      await api.updatePendingEdit(slug, id, { status: 'dismissed' });
      await loadPending();
    } catch {
      toast({ title: 'Could not dismiss that request.', tone: 'danger' });
    }
  };

  /** EX-2/EX-3: exports run in the JS-free sandboxed worker; the API returns the file.
   * React/HTML PDF and PNG exports first capture a static DOM+CSS snapshot of the live preview,
   * since the worker never executes artifact scripts. */
  const runExport = async (format: ExportFormat = exportFormat): Promise<void> => {
    if (!artifact || !version) return;
    const isReact = version.type === 'application/vnd.curio.react';
    const needsSnapshot = (format === 'pdf' || format === 'png') && SNAPSHOT_EXPORT_TYPES.has(version.type);
    setExportState('running');
    try {
      let renderedHtml: string | undefined;
      if (needsSnapshot) {
        try {
          const capture = snapshotCapturerRef.current;
          if (!capture) throw new Error('The preview has not finished loading.');
          renderedHtml = (await capture()).html;
        } catch (err) {
          // React has no JS-free fallback; static HTML degrades to the server-side render.
          if (isReact) {
            const reason = err instanceof Error ? err.message : 'The preview could not be captured.';
            toast({
              title: `${reason} Wait for the preview to finish loading and export again, or choose Standalone HTML (.html).`,
              tone: 'danger',
            });
            return;
          }
          renderedHtml = undefined;
        }
      }
      const { blob, filename } = await api.exportArtifact(artifact.slug, format, version.version, {
        ...(format === 'pdf' ? { pdf: presetToPdfOptions(pdfPreset) } : {}),
        ...(renderedHtml ? { renderedHtml } : {}),
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      const timer = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        exportRevokeTimersRef.current = exportRevokeTimersRef.current.filter((entry) => entry !== timer);
      }, 10_000);
      exportRevokeTimersRef.current.push(timer);
      toast({ title: `Exported ${filename}.`, tone: 'success' });
      announce(`Exported ${filename}.`);
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Export failed.', tone: 'danger' });
    } finally {
      setExportState('idle');
    }
  };

  const copyHandoff = async (): Promise<void> => {
    if (!artifact || !version) return;
    const text = continueInAgentPrompt({
      slug: artifact.slug,
      url: `${window.location.origin}/a/${artifact.slug}`,
      version: version.version,
    });
    const copied = await copyToClipboard(text);
    if (copied) {
      toast({ title: 'Handoff prompt copied.', tone: 'success' });
      announce('Handoff prompt copied.');
    } else {
      toast({ title: 'Could not copy the handoff prompt.', tone: 'danger' });
    }
  };

  /* UI-UX U3/U5: contextual command palette actions for this artifact. */
  const commandActions = useMemo<CommandAction[]>(() => {
    if (!artifact) return [];
    const actions: CommandAction[] = [];
    actions.push({
      id: 'focus',
      label: focusMode ? 'Exit focus mode' : 'Enter focus mode',
      hint: 'f',
      keywords: 'focus fullscreen immersive distraction',
      run: () => (focusMode ? exitFocusMode() : setFocusMode(true)),
    });
    if (version) {
      actions.push({
        id: 'inspect',
        label: 'Inspect artifact',
        hint: 'i',
        keywords: 'inspect trust sha256 metadata governance sandbox',
        run: () => setInspectOpen(true),
      });
    }
    if (!artifact.public) {
      actions.push({
        id: 'comments',
        label: commentsOpen ? 'Close comments rail' : 'Open comments rail',
        hint: 'c',
        keywords: 'comments rail discussion',
        run: toggleComments,
      });
      if (canComment && !editing && !checksOpen && !proposalsOpen && !shareOpen) {
        actions.push({
          id: 'annotate-region',
          label: annotateMode ? 'Exit area comment selection' : 'Select area to comment',
          hint: 'a',
          keywords: 'annotate region box select area comment',
          run: toggleAnnotateMode,
        });
      }
      if (hasRegionComments && !editing && !checksOpen && !proposalsOpen && !shareOpen) {
        actions.push({
          id: 'toggle-annotations',
          label: showAnnotations ? 'Hide region annotations' : 'Show region annotations',
          keywords: 'annotations boxes overlays pins toggle',
          run: toggleAnnotationsVisibility,
        });
      }
    }
    if (canPropose) {
      actions.push({
        id: 'propose',
        label: 'Propose an edit',
        keywords: 'propose edit change review contributor',
        run: () => {
          setProposeIntent(true);
          setProposalsOpen(true);
        },
      });
    }
    if (checksAvailable) {
      actions.push({
        id: 'checks',
        label: 'Run browser checks',
        keywords: 'checks desktop mobile preview review before share findings',
        run: () => setChecksOpen(true),
      });
    }
    if (canInvite) {
      actions.push({
        id: 'share',
        label: 'Share this artifact',
        keywords: 'share invite grants people',
        run: () => setShareOpen(true),
      });
    }
    if (
      version &&
      canEdit &&
      (COLLAB_TYPES.has(version.type) || version.type === 'text/csv' || SOURCE_EDIT_TYPES.has(version.type))
    ) {
      actions.push({
        id: 'edit',
        label: editing ? 'Exit edit mode' : 'Edit this artifact',
        hint: 'e',
        keywords: 'edit write source toggle',
        run: () => (editing ? exitEditMode() : setEditing(true)),
      });
    }
    if (version) {
      actions.push({
        id: 'handoff',
        label: 'Copy agent handoff prompt',
        keywords: 'handoff agent prompt copy continue',
        run: () => void copyHandoff(),
      });
      for (const format of ['pdf', 'html', 'docx', 'zip'] as const) {
        actions.push({
          id: `export-${format}`,
          label: format === 'html' ? 'Export as Standalone HTML' : `Export as ${format.toUpperCase()}`,
          keywords: `export download ${format}`,
          run: () => {
            setExportFormat(format);
            void runExport(format);
          },
        });
      }
    }
    return actions;
    // `copyHandoff` and `runExport` read only the state listed below, so the memo
    // always captures fresh closures whenever any of their inputs change.
  }, [
    artifact,
    version,
    commentsOpen,
    toggleComments,
    canComment,
    annotateMode,
    toggleAnnotateMode,
    hasRegionComments,
    showAnnotations,
    toggleAnnotationsVisibility,
    checksOpen,
    proposalsOpen,
    shareOpen,
    canPropose,
    canEdit,
    canInvite,
    editing,
    focusMode,
    exitFocusMode,
    exitEditMode,
    setEditing,
    pdfPreset,
  ]);
  useCommands(commandActions);

  /* A linked comment (`?comment=`) always reveals the Comments tab of the shared pane. */
  useEffect(() => {
    if (focusCommentId !== null) setPaneTab('comments');
  }, [focusCommentId]);

  /* One in-page view at a time: opening Review leaves Share, and opening Share leaves Review. */
  useEffect(() => {
    if (proposalsOpen) setShareOpen(false);
  }, [proposalsOpen]);
  useEffect(() => {
    if (shareOpen) setProposalsOpen(false);
  }, [shareOpen]);

  /* Suspend the right context pane while an in-page Review or Share view takes the full stage,
     so neither two-column view gets squeezed beside the Comments/History aside. */
  const inPageViewActive = Boolean((proposalsOpen && !artifact?.public) || (shareOpen && canInvite));
  useEffect(() => {
    sideRail?.setSuspended(inPageViewActive);
    return () => sideRail?.setSuspended(false);
  }, [sideRail, inPageViewActive]);

  /* Deep links: mirror the open view, pane, Focus and raw-source state into the URL. Only once
     this artifact has loaded (its permissions decide which views are really open) and its link
     has been applied, so a loading page never erases the link it was opened with. */
  const linkView: ArtifactLinkView | null =
    !artifact
      ? null
      : proposalsOpen && !artifact.public
        ? 'review'
        : shareOpen && canInvite
          ? 'share'
          : checksOpen && checksAvailable
            ? 'checks'
            : activityOpen
              ? 'activity'
              : null;
  const linkPane = paneOpen ? paneTab : null;
  const linkFocus = Boolean(artifact) && focusMode && artifact?.focus_mode_default !== true;
  const artifactLoaded = Boolean(artifact && version && artifact.slug === slug);
  useEffect(() => {
    if (!artifactLoaded || linkSlugRef.current !== slug) return;
    if (pendingSourceLinkRef.current) {
      pendingSourceLinkRef.current = false;
      if (!rawOpen) toggleRawSource();
      return;
    }
    replaceSearchParams(setSearchParams, (prev) => {
        const next = writeArtifactLink(prev, { view: linkView, pane: linkPane, focus: linkFocus, source: rawOpen });
      return next;
    });
  }, [artifactLoaded, slug, linkView, linkPane, linkFocus, rawOpen, setSearchParams, toggleRawSource]);

  const { acknowledgeProposalLink } = commentsState;
  const onProposalLink = useCallback(
    (proposalId: string | null) => acknowledgeProposalLink(slug ?? '', proposalId),
    [acknowledgeProposalLink, slug],
  );

  /* Adaptive contrast edge: when the artifact's own background blends into the page around it
     (white on the light theme, navy on the dark one), the canvas gets a hairline + soft shadow
     in the opposite tone. HTML/React report their edge colour over the bridge. */
  const [appBackground, setAppBackground] = useState<string | null>(null);
  const sandboxed = version ? version.type === 'text/html' || version.type === 'application/vnd.curio.react' : false;
  useEffect(() => setAppBackground(null), [slug, version?.version]);
  const canvasArtifact = useCallback((host: HTMLElement) => host.lastElementChild, []);
  useAdaptiveEdge(viewerRef, {
    artifact: canvasArtifact,
    reported: sandboxed ? appBackground ?? 'transparent' : null,
    enabled: Boolean(version) && !focusMode && !checksOpen,
    key: `${version?.type ?? ''}:${version?.version ?? ''}:${editing ? 'edit' : 'read'}:${rawOpen ? 'raw' : ''}`,
  });

  /* Reader fill: how the canvas fills the page for this type (see `readerFillMode`). */
  const readerFill = readerFillMode(version?.type, { editing, rawOpen, checksOpen });
  const shellRef = useRef<HTMLDivElement | null>(null);
  // Publish the shell's distance from the top of the page as `--workspace-top`, so a
  // viewport-filling canvas is exactly the space below the sticky header/toolbar/banner,
  // whatever their wrapped height. Focus mode hides that chrome, so the offset drops to 0.
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    let previousTop: number | null = null;
    const measure = (): void => {
      const top = Math.max(0, Math.round(shell.getBoundingClientRect().top + window.scrollY));
      if (previousTop === top) return;
      previousTop = top;
      shell.style.setProperty('--workspace-top', `${top}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    const header = document.querySelector<HTMLElement>('[data-app-header]');
    if (header) observer?.observe(header);
    const toolbar = document.querySelector<HTMLElement>('[data-artifact-toolbar]');
    if (toolbar && toolbar !== header) observer?.observe(toolbar);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [focusMode, readerFill, artifact?.slug]);

  if (error?.expiredVersion) {
    return (
      <ExpiredVersionPage
        slug={slug}
        detail={error.expiredVersion}
        authenticated={Boolean(me?.authenticated)}
      />
    );
  }

  if (error) {
    const status =
      error.status === 401
        ? 401
        : error.status === 404
          ? 404
          : error.status === 429
            ? 429
            : error.status >= 500 || error.status === 0
              ? 500
              : 403;
    return (
      <ErrorPage
        status={status}
        authenticated={Boolean(me?.authenticated)}
        onRetry={status === 429 || status === 500 ? () => void load() : undefined}
      />
    );
  }

  if (!artifact || !version) {
    return (
      <div
        className="flex min-h-[calc(100dvh-3rem)] flex-col gap-4 bg-[var(--color-canvas)] p-6 sm:p-10"
        role="status"
      >
        <span className="sr-only">Loading artifact…</span>
        <div aria-hidden="true" className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4">
          <div className="skeleton h-7 w-56 max-w-[60%]" />
          <div className="skeleton h-4 w-80 max-w-[80%]" />
          <div className="skeleton mt-2 min-h-[280px] flex-1 w-full" />
        </div>
      </div>
    );
  }

  // Task boards persist card moves and edits immediately without modal Edit -> Save mode.
  // Raw source editing covers the direct-source types plus single-file HTML/React; explicit Edit mode
  // remains limited to the inline editors (Markdown slides, Excalidraw, CSV).
  const isSourceEditable = SOURCE_EDIT_TYPES.has(version.type);
  const isEditable = isCollab || version.type === 'text/csv' || isSourceEditable || isSandboxViewer(version.type);
  /* A bundle authors several files while the raw pane edits one text body, so the loader refuses
     it after the click. Say so up front instead of firing an error toast. */
  const rawSourceUnsupported = version.content === null && version.files !== null;
  const isInlineEditable = isCollab || version.type === 'text/csv' || isSourceEditable;
  // JSON drafts must parse before they can be saved (line/column shown in the editor).
  const guardedSave = (): void => {
    const jsonError =
      draftJsonError ??
      (version.type === 'application/json' && (editing || rawOpen) && draft !== (version.content ?? '')
        ? jsonDraftError(draft)
        : null);
    if (jsonError) {
      toast({
        title: `Fix the JSON first: line ${jsonError.line}, column ${jsonError.column}.`,
        tone: 'warning',
      });
      return;
    }
    void save();
  };
  // The descriptor preserves exact-version file names without bundle bodies; a loaded source
  // version already has them directly.
  const versionFileNames =
    version.files && Object.keys(version.files).length > 0 ? Object.keys(version.files) : viewerFiles;
  const collabUser = {
    name: me?.user?.email ?? 'viewer',
    color: presenceColor(me?.user?.email ?? 'viewer'),
  };

  const folderName = folders.find((folder) => folder.id === artifact.folder_id)?.name ?? null;

  const deleteCurrentArtifact = async (): Promise<void> => {
    if (!artifact.owned || deleting) return;
    setDeleting(true);
    try {
      await api.deleteArtifact(artifact.slug, { permanent: deletePermanent });
      setDeleteConfirmOpen(false);
      setDeletePermanent(false);
      toast({ title: deletePermanent ? 'Artifact permanently deleted' : 'Artifact deleted', tone: 'info' });
      navigate('/');
    } catch (err) {
      toast({
        title: 'Could not delete artifact',
        description: err instanceof ApiError ? err.message : undefined,
        tone: 'danger',
      });
    } finally {
      setDeleting(false);
    }
  };

  /* In-page Review / Share views replace the canvas; both keep the artifact header. */
  const reviewPrimary = proposalCount > 0 && canReview;
  const reviewViewOpen = proposalsOpen && !artifact.public;
  const shareViewOpen = shareOpen && canInvite;
  const inPageView: 'review' | 'share' | null = reviewViewOpen ? 'review' : shareViewOpen ? 'share' : null;
  const latestOpenProposal = openProposals.reduce<EditProposalSummary | null>(
    (latest, proposal) => (latest === null || proposal.created_at > latest.created_at ? proposal : latest),
    null,
  );
  /** "View" and Escape both return from an in-page view to the artifact itself. */
  const closeInPageView = (): void => {
    setProposalsOpen(false);
    setProposeIntent(false);
    setProposalTargetId(null);
    setShareOpen(false);
  };

  // Browser checks replace the preview while open; both show the same exact version.
  const checksPanel = checksOpen ? (
    <BrowserChecks
      slug={artifact.slug}
      version={version.version}
      latestVersion={artifact.current_version}
      canRun={canEdit}
      canShare={canInvite}
      view={browserChecks.view}
      viewError={browserChecks.error}
      onReloadView={browserChecks.reload}
      onShare={() => setShareOpen(true)}
      onClose={() => setChecksOpen(false)}
    />
  ) : null;

  /** Keep a separate title row on narrow screens, including at increased zoom. */
  const topBarContent = (
    <DropdownMenu.Root open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
    <div className="workspace-toolbar" data-print-hide data-artifact-toolbar>
      {/* Library return: the artifact always leads back to the gallery in one action. */}
      <Link
        to="/"
        aria-label="Back to gallery"
        title={folderName ? `Back to gallery (${folderName})` : 'Back to gallery'}
        data-testid="workspace-library-link"
        data-touch-target
        className="btn btn-ghost workspace-toolbar__back"
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          startAppViewTransition(() => navigate('/'), { heroSlug: artifact.slug });
        }}
      >
        <ArrowLeft aria-hidden="true" />
        <span className="workspace-toolbar__back-label">Library</span>
      </Link>

      {/* Title + version: one truncating mono line; every secondary artifact action stays behind
          the chevron or the More trigger so a long title can never push the actions off row. */}
        <div className="workspace-toolbar__title-group" style={{ minWidth: '7.5rem' }}>
          <h1
            className="workspace-toolbar__title"
            title={artifact.title}
            onClick={() => setActionsMenuOpen((open) => !open)}
          >
            {artifact.icon ? <span aria-hidden="true" className="shrink-0">{artifact.icon}</span> : null}
            <span
              className="workspace-toolbar__title-text"
              style={
                heroTransitionSlug === artifact.slug
                  ? { viewTransitionName: 'curio-artifact-title', width: 'fit-content' }
                  : undefined
              }
            >
              {artifact.title}
            </span>
          </h1>
          <button
            type="button"
            className="workspace-toolbar__menu-trigger"
            aria-label="More artifact actions"
            aria-haspopup="menu"
            aria-expanded={actionsMenuOpen}
            data-testid="artifact-actions-menu"
            data-touch-target
            onClick={() => setActionsMenuOpen((open) => !open)}
          >
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={8}
            collisionPadding={16}
            className="curio-overlay-shadow curio-spring-pop curio-scrollbar z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 overflow-y-auto overscroll-contain border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1.5 text-sm"
          >
            {/* Header metadata block */}
            <div className="border-b border-[var(--color-line)] px-2.5 py-2">
              <p className="truncate font-mono text-xs text-[var(--color-ink-soft)]">
                v{version.version} · {version.client || 'web'} · {(version.byte_size / 1024).toFixed(1)} KiB
              </p>
              <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--color-muted)]">
                {artifact.slug} · {new Date(version.created_at).toLocaleDateString()}
              </p>
              {folderName ? (
                <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--color-muted)]">
                  Folder: {folderName}
                </p>
              ) : null}
            </div>

            {liveVersion !== null ? (
              <div className="py-1">
                <ToolbarMenuEntry
                  label={`New version v${liveVersion} — reload`}
                  icon={<RefreshCw className="h-4 w-4" />}
                  testId="live-badge"
                  onSelect={() => {
                    if (hasUnsavedChanges) {
                      setUnsavedDialogOpen(true);
                    } else if (isHistoricalVersion) {
                      navigate(`/a/${artifact.slug}`);
                    } else {
                      void reloadToLatest();
                    }
                  }}
                />
              </div>
            ) : null}

            {/* Group 1: the reader's working actions, then export and the agent handoff. */}
            <div className="py-1">
              {!canEdit && !canComment ? (
                <p
                  data-testid="menu-readonly-note"
                  className="px-2.5 py-1 text-[11px] leading-snug text-[var(--color-muted)]"
                >
                  Read-only access: editing, comments and edit requests are unavailable.
                </p>
              ) : null}
              {canEdit && isInlineEditable ? (
                <ToolbarMenuEntry
                  label={editing ? 'Done editing' : 'Edit artifact'}
                  icon={<Pencil className="h-4 w-4" />}
                  testId={editing ? 'exit-edit-mode' : 'enter-edit-mode'}
                  pressed={editing}
                  disabled={!editing && sourceLoading}
                  onSelect={() => (editing ? exitEditMode() : setEditing(true))}
                />
              ) : null}
              {canPropose && !canEdit ? (
                <ToolbarMenuEntry
                  label="Propose edit"
                  icon={<GitPullRequest className="h-4 w-4" />}
                  testId="propose-edit"
                  onSelect={() => {
                    setProposeIntent(true);
                    setProposalsOpen(true);
                  }}
                />
              ) : null}
              {!artifact.public && canComment ? (
                <ToolbarMenuEntry
                  label="Edit requests"
                  icon={<MessageSquarePlus className="h-4 w-4" />}
                  testId="request-edit"
                  count={pendingRequests.length}
                  pressed={pendingOpen}
                  onSelect={() => (pendingOpen ? setPendingOpen(false) : openPendingComposer())}
                />
              ) : null}
              {checksAvailable ? (
                <ToolbarMenuEntry
                  label={browserChecks.view?.status ? `Checks (${checkStatusLabel(browserChecks.view.status)})` : 'Checks'}
                  icon={<MonitorCheck className="h-4 w-4" />}
                  testId="checks-button"
                  pressed={checksOpen}
                  onSelect={() => setChecksOpen((open) => !open)}
                />
              ) : null}
              <ToolbarMenuEntry
                label="Activity"
                icon={<Activity className="h-4 w-4" />}
                testId="activity-button"
                pressed={activityOpen}
                onSelect={() => setActivityOpen(true)}
              />
              {!artifact.public ? (
                <ToolbarMenuEntry
                  label="Comments"
                  icon={<MessageSquare className="h-4 w-4" />}
                  testId="comments-button"
                  count={openCommentsCount}
                  pressed={commentsOpen}
                  shortcut="c"
                  onSelect={toggleComments}
                />
              ) : null}
              {!artifact.public && canComment && !editing && !checksOpen ? (
                <ToolbarMenuEntry
                  label={annotateMode ? 'Exit area selection' : 'Select area to comment'}
                  icon={<SquareDashedMousePointer className="h-4 w-4" />}
                  testId="menu-annotate-button"
                  pressed={annotateMode}
                  shortcut="a"
                  onSelect={toggleAnnotateMode}
                />
              ) : null}
              {!artifact.public && hasRegionComments && !editing && !checksOpen ? (
                <ToolbarMenuEntry
                  label={showAnnotations ? 'Hide area annotations' : 'Show area annotations'}
                  icon={showAnnotations ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                  testId="menu-annotations-toggle"
                  pressed={showAnnotations}
                  onSelect={toggleAnnotationsVisibility}
                />
              ) : null}
              <div
                className="flex items-center gap-2 px-2.5 py-1.5"
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                <Download className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                <span className="inline-flex items-stretch min-w-0 flex-1">
                  <label className="sr-only" htmlFor="export-format">
                    Export format
                  </label>
                  <CurioSelect
                    id="export-format"
                    aria-label="Export format"
                    value={exportFormat}
                    onChange={(val) => setExportFormat(val as ExportFormat)}
                    options={[
                      { value: 'pdf', label: 'PDF' },
                      { value: 'html', label: 'Standalone HTML (.html)' },
                      { value: 'docx', label: 'Word (.docx)' },
                      { value: 'pptx', label: 'PowerPoint' },
                      { value: 'xlsx', label: 'Excel (.xlsx)' },
                      { value: 'png', label: 'PNG' },
                      { value: 'zip', label: 'Zip' },
                      { value: 'raw', label: version.type === 'text/csv' ? 'CSV (native .csv)' : 'Raw' },
                    ]}
                    size="sm"
                    className="min-w-0 flex-1 border-r-0 px-1.5 py-1 font-mono"
                    data-testid="export-format"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      void runExport();
                    }}
                    disabled={exportState === 'running'}
                    className="curio-control-sm inline-flex items-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 font-mono text-xs text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
                    data-testid="export-run"
                  >
                    {exportState === 'running' ? '…' : 'Export'}
                  </button>
                </span>
              </div>
              {/* EX-2: the PDF layout only matters for the PDF format, so it appears just for it. */}
              {exportFormat === 'pdf' && version ? (
                <div
                  className="flex items-center gap-2 px-2.5 py-1.5"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  {/* Spacer matches the row above so both selects start at the same edge. */}
                  <span className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <label className="sr-only" htmlFor="export-pdf-layout">
                    PDF layout
                  </label>
                  <CurioSelect
                    id="export-pdf-layout"
                    aria-label="PDF layout"
                    value={pdfPreset}
                    onChange={(val) => setPdfPreset(val as PdfPreset)}
                    options={pdfPresetOptions(version)}
                    size="sm"
                    className="min-w-0 flex-1 font-mono"
                    data-testid="export-pdf-layout"
                  />
                </div>
              ) : null}
              <DropdownMenu.Item asChild>
                <a
                  href={`/api/v1/artifacts/${artifact.slug}/download`}
                  download
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <FileDown className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>{versionFileNames.length > 0 ? 'Download .zip' : 'Download raw'}</span>
                </a>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => void copyHandoff()}
                className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <Terminal className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                <span>Continue in any agent</span>
              </DropdownMenu.Item>
            </div>

            <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />

            {/* Group 2: Organize, History, Source, Refresh, Inspect, Focus */}
            <div className="py-1">
              {artifact.owned ? (
                <DropdownMenu.Item
                  onSelect={() => void duplicate()}
                  data-testid="duplicate-artifact"
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <Copy className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Duplicate</span>
                </DropdownMenu.Item>
              ) : null}
              {me?.authenticated && (!artifact.forking_disabled || artifact.owned) ? (
                <DropdownMenu.Item
                  onSelect={() => setSaveAsTemplateOpen(true)}
                  data-testid="save-as-template-menu-item"
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <LayoutTemplate className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Save as template…</span>
                </DropdownMenu.Item>
              ) : null}
              {artifact.owned ? (
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger
                    data-testid="move-to-folder-trigger"
                    // Keep the submenu anchored when the pointer leaves the trigger towards the
                    // submenu. Without this, Radix moves focus back to the parent menu when the
                    // pointer jumps straight onto a submenu item, and the focus-out closes the
                    // submenu before the item can be clicked.
                    onPointerLeave={(event) => event.preventDefault()}
                    className="flex cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] data-[state=open]:bg-[var(--color-surface-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <FolderInput className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                      <span className="truncate">Move to folder</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--color-muted)]">
                      {folderName ? <span className="max-w-20 truncate font-mono">{folderName}</span> : null}
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent
                      sideOffset={6}
                      collisionPadding={16}
                      data-testid="move-to-folder-menu"
                      className="curio-overlay-shadow z-50 max-h-72 min-w-48 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
                    >
                      <DropdownMenu.Item
                        onSelect={() => void moveToFolder('')}
                        data-testid="move-to-folder-none"
                        className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                      >
                        <span>No folder (root)</span>
                        {!artifact.folder_id ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" /> : null}
                      </DropdownMenu.Item>
                      {folderOptions.length > 0 ? (
                        <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
                      ) : null}
                      {folderOptions.map((option) => (
                        <DropdownMenu.Item
                          key={option.id}
                          onSelect={() => void moveToFolder(option.id)}
                          data-testid={`move-to-folder-option-${option.id}`}
                          className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                        >
                          <span className="truncate">{option.label}</span>
                          {artifact.folder_id === option.id ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
                          ) : null}
                        </DropdownMenu.Item>
                      ))}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
              ) : null}
              <DropdownMenu.Item
                onSelect={() => void fork()}
                className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <GitFork className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                <span>Fork</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item asChild>
                <Link
                  to={`/a/${artifact.slug}/history`}
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <History className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>History &amp; diff</span>
                </Link>
              </DropdownMenu.Item>
              {artifact.owned ? (
                <DropdownMenu.Item
                  onSelect={() => setMaxVersionsOpen(true)}
                  data-testid="open-max-versions-dialog"
                  className="flex cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <span className="flex items-center gap-2.5">
                    <History className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                    <span>Version limit</span>
                  </span>
                  <span className="font-mono text-[11px] text-[var(--color-muted)]">
                    {versions.length || artifact.current_version}/{artifact.effective_max_versions ?? 5}
                  </span>
                </DropdownMenu.Item>
              ) : null}
              {isEditable ? (
                <>
                  {rawSourceUnsupported && !rawOpen ? (
                    <p
                      data-testid="raw-source-unavailable-hint"
                      className="px-2.5 py-1 text-[11px] leading-snug text-[var(--color-muted)]"
                    >
                      Raw source edits a single text file; this artifact is a multi-file bundle.
                    </p>
                  ) : null}
                  <ToolbarMenuEntry
                    label={rawOpen ? 'Hide raw source' : 'Raw source + preview'}
                    icon={<Code2 className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />}
                    disabled={rawSourceUnsupported && !rawOpen}
                    onSelect={() => toggleRawSource()}
                  />
                </>
              ) : null}
              {refreshSchedule && canEdit ? (
                <DropdownMenu.Item
                  onSelect={() => void runRefresh()}
                  disabled={refreshing || !(refreshSchedule.enabled || refreshSchedule.last_status === 'paused_error')}
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] data-[disabled]:opacity-50"
                >
                  <RefreshCw className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Refresh data</span>
                </DropdownMenu.Item>
              ) : null}
              <DropdownMenu.Item
                onSelect={() => setShowDetailsBar((current) => !current)}
                data-testid="toggle-details-bar"
                className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <Tag className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                <span>{showDetailsBar ? 'Hide tags & sandbox info' : 'Show tags & sandbox info'}</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => setInspectOpen(true)}
                className="flex cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <span className="flex items-center gap-2.5">
                  <Info className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Inspect artifact</span>
                </span>
                <kbd className="font-mono text-[11px] text-[var(--color-muted)]">i</kbd>
              </DropdownMenu.Item>
              {(artifact.role === 'owner' || artifact.role === 'co_owner') && (
                <DropdownMenu.CheckboxItem
                  checked={artifact.focus_mode_default}
                  disabled={savingFocusDefault}
                  onCheckedChange={(checked) => void changeFocusDefault(checked === true)}
                  className="relative flex cursor-pointer items-center py-1.5 pl-9 pr-2.5 text-[var(--color-ink)] outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <DropdownMenu.ItemIndicator className="absolute left-2.5" aria-hidden="true">✓</DropdownMenu.ItemIndicator>
                  Open in Focus mode by default
                </DropdownMenu.CheckboxItem>
              )}
            </div>

            {artifact.owned ? (
              <>
                <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
                <div className="py-1">
                  <DropdownMenu.Item
                    onSelect={() => setDeleteConfirmOpen(true)}
                    disabled={Boolean(artifact.legal_hold)}
                    data-testid="delete-artifact-trigger"
                    className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-danger)] outline-none data-[highlighted]:bg-[var(--color-danger-soft)] data-[disabled]:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    <span>{artifact.legal_hold ? 'Delete (legal hold)' : 'Delete'}</span>
                  </DropdownMenu.Item>
                </div>
              </>
            ) : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>

      {/* Version marker: the exact snapshot on screen, one click from any other version. */}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label="Select version"
            data-testid="version-select-trigger"
            data-touch-target
            className="meta workspace-toolbar__version"
          >
            v{version.version}
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="start"
            sideOffset={8}
            collisionPadding={16}
            data-testid="version-select-menu"
            className="curio-overlay-shadow curio-spring-pop z-50 max-h-80 w-72 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
          >
            <div className="border-b border-[var(--color-line)] px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
              Versions ({versions.length || 1} / {artifact.effective_max_versions ?? 5} max)
            </div>
            <div className="py-1">
              {(versions.length > 0 ? versions : version ? [version] : []).map((option) => {
                const active = option.version === version.version;
                return (
                  <DropdownMenu.Item
                    key={option.version}
                    onSelect={() => {
                      if (!active) navigate(`/a/${artifact.slug}/v/${option.version}`);
                    }}
                    data-testid={`version-option-${option.version}`}
                    className="flex cursor-pointer items-start justify-between gap-2 px-2.5 py-1.5 text-xs text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 font-mono">
                        <span className="font-medium">v{option.version}</span>
                        {option.version === artifact.current_version ? (
                          <span className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1 py-0 text-[10px] uppercase text-[var(--color-muted)]">
                            latest
                          </span>
                        ) : null}
                      </span>
                      {option.change_note ? (
                        <span className="mt-0.5 block truncate text-[11px] text-[var(--color-muted)]">
                          {option.change_note}
                        </span>
                      ) : null}
                    </span>
                    {active ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" /> : null}
                  </DropdownMenu.Item>
                );
              })}
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>

      {/* Star: one inline toggle, independent of every menu. */}
      <button
        type="button"
        onClick={() => void toggleStar()}
        aria-label={artifact.starred ? 'Unstar artifact' : 'Star artifact'}
        aria-pressed={artifact.starred}
        title={artifact.starred ? 'Unstar' : 'Star'}
        data-testid="toolbar-star"
        data-touch-target
        className="btn btn-ghost btn-icon workspace-toolbar__star curio-star-host"
      >
        <Star
          className={[artifact.starred ? 'fill-current' : '', starBurst ? 'curio-star-pop' : ''].filter(Boolean).join(' ') || undefined}
          aria-hidden="true"
        />
        <StarBurst active={starBurst} />
      </button>

      <span className="workspace-toolbar__spacer" aria-hidden="true" />

      {/* Reader actions: Focus (Artifact view only), View (when in Review/Share), Review change,
          Comments (with count + blue attention dot), Share and the single More menu. */}
      <div className="workspace-toolbar__actions">
        {inPageView === null ? (
          <ToolbarButton
            label={focusMode ? 'Exit focus' : 'Focus on artifact'}
            title={focusMode ? 'Exit focus (f)' : 'Focus on artifact (f)'}
            icon={focusMode ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            testId="toolbar-focus"
            variant="ghost"
            pressed={focusMode}
            onClick={() => (focusMode ? exitFocusMode() : setFocusMode(true))}
          />
        ) : (
          <ToolbarButton
            label="View artifact"
            icon={<Eye aria-hidden="true" />}
            text="View"
            testId="view-artifact-button"
            onClick={closeInPageView}
          />
        )}

        {artifact.public || artifact.role === null || reviewViewOpen ? null : (
          <ToolbarButton
            label={reviewPrimary ? `Review change (${proposalCount} open)` : 'Review'}
            title="Review change"
            icon={<GitPullRequest aria-hidden="true" />}
            text={reviewPrimary ? 'Review change' : 'Review'}
            count={proposalCount}
            testId="proposals-button"
            variant={inPageView === null && reviewPrimary ? 'primary' : 'soft'}
            disabled={artifact.public}
            onClick={() => setProposalsOpen(true)}
          />
        )}

        {!artifact.public && artifact.role !== null && inPageView === null ? (
          <ToolbarButton
            label={`Comments${openCommentsCount > 0 ? ` (${openCommentsCount})` : ''}${needsCommentReply ? ' — needs your reply' : ''}`}
            title={needsCommentReply ? 'Comments — unread reply or mention (c)' : 'Comments (c)'}
            icon={<MessageSquare aria-hidden="true" />}
            text="Comments"
            count={openCommentsCount}
            badge={
              needsCommentReply ? (
                <span className="workspace-toolbar__dot" data-testid="comments-attention-dot" aria-hidden="true" />
              ) : undefined
            }
            testId="toolbar-comments-button"
            variant="soft"
            pressed={paneOpen}
            onClick={() => (paneOpen ? sideRail?.close() : showPane('comments'))}
          />
        ) : null}

        {!artifact.public && canComment && inPageView === null && !editing && !checksOpen ? (
          <ToolbarButton
            label="Select area to comment"
            title={annotateMode ? 'Exit area selection (Esc)' : 'Select area to comment (a)'}
            icon={<SquareDashedMousePointer aria-hidden="true" />}
            testId="toolbar-annotate-button"
            variant="ghost"
            pressed={annotateMode}
            onClick={toggleAnnotateMode}
          />
        ) : null}

        {!artifact.public && artifact.role !== null && inPageView === null && !editing && !checksOpen && hasRegionComments ? (
          <ToolbarButton
            label="Region annotations"
            title={showAnnotations ? 'Hide region annotations' : 'Show region annotations'}
            icon={showAnnotations ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
            testId="toolbar-annotations-toggle"
            variant="ghost"
            pressed={showAnnotations}
            onClick={toggleAnnotationsVisibility}
          />
        ) : null}

        {canInvite && !shareViewOpen ? (
          <ToolbarButton
            label="Share"
            icon={<Share2 aria-hidden="true" />}
            text="Share"
            testId="share-button"
            variant={proposalCount === 0 ? 'primary' : 'soft'}
            onClick={() => setShareOpen(true)}
          />
        ) : null}

        <ToolbarMenuTrigger label="More workspace actions" testId="artifact-more-menu" />
      </div>
    </div>
    </DropdownMenu.Root>
  );

  return (
    <div ref={shellRef} className="workspace-shell" data-reader-fill={inPageView ? undefined : readerFill}>
      {artifactHeader.target ? createPortal(topBarContent, artifactHeader.target) : topBarContent}

      {/* In-page Review / Share views: the canvas stays mounted (hidden) underneath, so opening
          them never reloads the sandboxed artifact. Escape or "View" returns to the artifact. */}
      {inPageView ? (
        <section
          data-workspace-view={inPageView}
          aria-label={inPageView === 'review' ? 'Review changes' : 'Share artifact'}
          className="curio-screen workspace-view"
        >
          {reviewViewOpen ? (
            <Suspense fallback={<p className="workspace-view__loading">Loading review…</p>}>
              <ProposalsDrawer
                key={artifact.slug}
                slug={artifact.slug}
                open={proposalsOpen}
                startInComposer={proposeIntent}
                targetProposalId={proposalTargetId}
                onProposalLink={onProposalLink}
                commentCount={openCommentsCount}
                discussion={
                  <Suspense fallback={<div className="p-2 text-xs text-[var(--color-muted)]">Loading comments…</div>}>
                    <CommentRail
                      slug={artifact.slug}
                      comments={allComments}
                      canComment={Boolean(canComment)}
                      canReact={!artifact.public}
                      canCancelAnyRun={canCancelAnyRun}
                      currentUserEmail={me?.user?.email}
                      isArtifactOwner={Boolean(artifact.owned)}
                      agentProgress={Object.values(agentProgress)}
                      onChange={() => {
                        lastAnchorRef.current = null;
                        void refreshCommentsOnly(artifact.slug);
                      }}
                    />
                  </Suspense>
                }
                {...(canInvite ? { onShare: () => setShareOpen(true) } : {})}
                onOpenComments={() => {
                  closeInPageView();
                  showPane('comments');
                }}
                onOpenChange={(next) => {
                  setProposalsOpen(next);
                  if (!next) {
                    setProposeIntent(false);
                    // Closing the drawer consumes the link; a stale target must not pin the next open.
                    setProposalTargetId(null);
                  }
                }}
                onChanged={() => {
                  void load();
                }}
              />
            </Suspense>
          ) : null}
          {shareViewOpen ? (
            <Suspense fallback={null}>
              <ShareDialog key={artifact.slug} artifact={artifact} onClose={() => setShareOpen(false)} />
            </Suspense>
          ) : null}
        </section>
      ) : null}

      {artifact.forked_from || showDetailsBar ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2 text-xs"
          data-testid="artifact-tags-bar"
          data-print-hide
        >
          {artifact.forked_from ? (
            <span className="border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1" data-testid="fork-lineage">
              Forked from another artifact
            </span>
          ) : null}
          {showDetailsBar ? (
            <>
              {(artifact.tags ?? []).map((value) => (
                <span key={value} className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-1 font-mono text-[var(--color-ink-soft)]">
                  #{value}
                </span>
              ))}
              {canTag ? (
                <span className="flex items-center gap-1">
                  <Tag className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                  <label className="sr-only" htmlFor="artifact-tags">
                    Tags (comma separated)
                  </label>
                  <input
                    id="artifact-tags"
                    value={tagDraft}
                    onChange={(event) => setTagDraft(event.target.value)}
                    placeholder="tags, comma separated"
                    className="curio-control-sm w-48 border border-[var(--color-line)] px-2 py-1 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => void saveTags()}
                    className="curio-control-sm inline-flex items-center border border-[var(--color-line)] px-2 py-1 text-xs"
                  >
                    Save tags
                  </button>
                </span>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {artifact.public && artifact.public_notice_enabled ? (
        <div className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm text-[var(--color-warning)]" role="note">
          <strong>Unverified user-generated content.</strong> This page was published through a public link. It runs in a
          sandboxed frame with no access to your session, cookies, or network.
        </div>
      ) : null}

      {isHistoricalVersion ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface-weak)] px-4 py-2 text-xs text-[var(--color-ink-soft)]"
          role="note"
          data-testid="historical-version-banner"
        >
          <span>
            Viewing historical snapshot <strong className="font-mono text-[var(--color-ink)]">v{version.version}</strong> (read-only). Latest is{' '}
            <strong className="font-mono text-[var(--color-ink)]">v{artifact.current_version}</strong>.
          </span>
          <Link
            to={`/a/${artifact.slug}`}
            className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
          >
            Jump to latest
          </Link>
        </div>
      ) : null}

      {isCollab && editing ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2 text-sm"
          data-print-hide
        >
          {canEdit ? (
            <button
              type="button"
              onClick={() => void saveNamedVersion()}
              disabled={snapshotState === 'saving'}
              data-testid="save-named-version"
              className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
            >
              {snapshotState === 'saving' ? 'Saving…' : 'Save named version'}
            </button>
          ) : null}
          <span className="text-xs text-[var(--color-muted)]">
            {canEdit
              ? 'Edits sync live over the collaboration room and autosave as snapshots.'
              : 'You have read-only access; other editors appear as live cursors.'}
          </span>
        </div>
      ) : null}

      {/* M28: data freshness against the refresh schedule. Only people with a role on the artifact
          see it: anonymous public-link viewers never learn connector, target, or error details. */}
      {refreshSchedule && artifact.role !== null ? (
        <RefreshFreshness
          schedule={refreshSchedule}
          now={refreshNowTick}
          snapshot={isHistoricalVersion ? { viewing: version.version, latest: artifact.current_version } : null}
          canRefresh={canEdit}
          refreshing={refreshing}
          onRefreshNow={() => void runRefresh()}
        />
      ) : null}

      {revoked ? (
        <div className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm text-[var(--color-warning)]" role="alert">
          Your live session ended because access changed. Reload to continue with your current permissions.
        </div>
      ) : null}

      {canEdit && isEditable && ((editing && !isCollab) || (rawOpen && !editing && draft !== (version.content ?? ''))) ? (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-2 text-sm"
          data-print-hide
        >
          <button
            type="button"
            onClick={guardedSave}
            disabled={saveState === 'saving' || draftJsonError !== null}
            title={draftJsonError ? `Invalid JSON at line ${draftJsonError.line}, column ${draftJsonError.column}` : undefined}
            data-testid="save-draft"
            className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
          >
            {saveState === 'saving' ? 'Saving…' : `Save as v${artifact.current_version + 1}`}
          </button>
          {draftJsonError ? (
            <span className="text-xs text-[var(--color-danger)]" role="status" data-testid="save-blocked-json">
              Invalid JSON: line {draftJsonError.line}, column {draftJsonError.column}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => toggleRawSource()}
            className="border border-[var(--color-line)] px-3 py-1.5"
          >
            {rawOpen ? 'Hide source' : 'Source'}
          </button>
          <span className="text-xs text-[var(--color-muted)]">Saving writes a new immutable version.</span>
        </div>
      ) : null}

      {conflict ? (
        <div className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-sm text-[var(--color-warning)]" role="alert">
          <p className="font-medium">Version conflict</p>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-xs">{conflict}</pre>
          <button type="button" onClick={() => hasUnsavedChanges ? setUnsavedDialogOpen(true) : void reloadToLatest()} className="mt-2 border border-[var(--color-warning)] px-2 py-1">
            Reload latest version
          </button>
        </div>
      ) : null}

      {/* Reader chrome: the artifact canvas, then the review callout. */}
      <div
        className="workspace-reader"
        data-hidden={inPageView ? 'true' : undefined}
        data-reader-fill={readerFill}
        data-reader-type={version.type}
      >
        {/* UI-UX U5: Raw source + live preview side-by-side with a resizable,
           keyboard-accessible split pane (stacked below md). */}
        {rawOpen ? (
        <Suspense fallback={null}>
          <SplitPane
            label="Source and preview"
            left={
              <RawSourceEditor
                content={draft}
                readOnly={!canEdit || (isCollab && editing)}
                onChange={(next) => {
                  setDraft(next);
                  if (!isCollab) setEditing(true);
                }}
              />
            }
            right={
              <div ref={viewerRef} data-artifact-canvas className="workspace-canvas" data-testid="artifact-canvas">
                {!artifact.public && !focusMode && !editing && !checksOpen && inPageView === null ? (
                  <RegionAnnotationLayer
                    slug={artifact.slug}
                    artifactType={version.type}
                    currentVersion={version.version}
                    canvasRef={viewerRef}
                    comments={allComments}
                    annotateMode={annotateMode}
                    showAnnotations={showAnnotations}
                    hoveredCommentId={hoveredCommentId}
                    focusedCommentId={focusCommentId}
                    flashingCommentId={flashingCommentId}
                    sandboxBridge={sandboxRegionBridge}
                    excalidrawBridge={excalidrawRegionBridge}
                    onHoverComment={setHoveredCommentId}
                    onSelectComment={(commentId) => {
                      showPane('comments');
                      setFocusCommentId(commentId);
                      flashRegionComment(commentId);
                    }}
                    onPosted={(commentId) => {
                      setAnnotateMode(false);
                      void refreshCommentsOnly(artifact.slug);
                      flashRegionComment(commentId);
                      toast({ title: 'Comment posted on selected area.', tone: 'success' });
                      announce('Comment posted on selected area.');
                    }}
                    onExitAnnotate={() => setAnnotateMode(false)}
                  />
                ) : null}
                {checksPanel ?? (
                  <ViewerErrorBoundary key={slug} resetKey={`${slug}:${version?.version}`}>
                    <ViewerSwitch
                      artifact={artifact}
                      version={isCollab && !editing ? { ...version, content: draft } : version}
                      url={`${window.location.origin}/a/${artifact.slug}`}
                      maxDownloadBytes={MAX_DOWNLOAD_BYTES}
                      editing={isBoard ? Boolean(canEdit && !isHistoricalVersion) : editing}
                      draftContent={draft}
                      comments={allComments}
                      canComment={Boolean(canComment)}
                      onCommentPosted={() => void refreshCommentsOnly(artifact.slug)}
                      saveState={saveState}
                      agentProgress={Object.values(agentProgress)}
                      canReact={!artifact.public}
                      canCancelAnyRun={canCancelAnyRun}
                      currentUserEmail={me?.user?.email}
                      showSandboxStatus={showDetailsBar}
                      onSandboxSelection={handleSandboxSelection}
                      onRegisterSnapshot={handleRegisterSnapshot}
                      onRegisterRegionBridge={setSandboxRegionBridge}
                      onRegisterExcalidrawBridge={setExcalidrawRegionBridge}
                      renderDoc={viewerDoc}
                      onAppearance={setAppBackground}
                      onSaveShortcut={canEdit && editing ? guardedSave : undefined}
                      onEditContent={isBoard ? saveBoardInstant : (next) => setDraft(next)}
                      collab={
                        isCollab && editing && me?.authenticated
                          ? {
                              editable: Boolean(canEdit),
                              user: collabUser,
                              onAccessRevoked: () => setRevoked(true),
                              onReadOnly: () => toast({ title: 'An owner downgraded your role; this session is read-only now.', tone: 'warning' }),
                              onSelectionChange: handleSelectionChange,
                              onCommentPosted: () => void refreshCommentsOnly(artifact.slug),
                              onSave: () => void saveNamedVersion(),
                              saving: snapshotState === 'saving',
                              onDone: exitEditMode,
                            }
                          : undefined
                      }
                    />
                  </ViewerErrorBoundary>
                )}
              </div>
            }
          />
        </Suspense>
      ) : (
        <div ref={viewerRef} data-artifact-canvas className="workspace-canvas" data-testid="artifact-canvas">
          {!artifact.public && !focusMode && !editing && !checksOpen && inPageView === null ? (
            <RegionAnnotationLayer
              slug={artifact.slug}
              artifactType={version.type}
              currentVersion={version.version}
              canvasRef={viewerRef}
              comments={allComments}
              annotateMode={annotateMode}
              showAnnotations={showAnnotations}
              hoveredCommentId={hoveredCommentId}
              focusedCommentId={focusCommentId}
              flashingCommentId={flashingCommentId}
              sandboxBridge={sandboxRegionBridge}
              excalidrawBridge={excalidrawRegionBridge}
              onHoverComment={setHoveredCommentId}
              onSelectComment={(commentId) => {
                showPane('comments');
                setFocusCommentId(commentId);
                flashRegionComment(commentId);
              }}
              onPosted={(commentId) => {
                setAnnotateMode(false);
                void refreshCommentsOnly(artifact.slug);
                flashRegionComment(commentId);
                toast({ title: 'Comment posted on selected area.', tone: 'success' });
                announce('Comment posted on selected area.');
              }}
              onExitAnnotate={() => setAnnotateMode(false)}
            />
          ) : null}
          {preview !== null && preview !== version.content ? (
            <p className="px-3 py-1 text-xs text-[var(--color-muted)]" data-print-hide>Live edits · not yet published as a version</p>
          ) : null}
          {checksPanel ?? (
            <ViewerErrorBoundary key={slug} resetKey={`${slug}:${version?.version}`}>
              <ViewerSwitch
                artifact={artifact}
                version={preview === null ? version : { ...version, content: preview }}
                url={`${window.location.origin}/a/${artifact.slug}`}
                maxDownloadBytes={MAX_DOWNLOAD_BYTES}
                editing={isBoard ? Boolean(canEdit && !isHistoricalVersion) : editing}
                draftContent={draft}
                comments={allComments}
                canComment={Boolean(canComment)}
                onCommentPosted={() => void refreshCommentsOnly(artifact.slug)}
                saveState={saveState}
                agentProgress={Object.values(agentProgress)}
                canReact={!artifact.public}
                canCancelAnyRun={canCancelAnyRun}
                currentUserEmail={me?.user?.email}
                showSandboxStatus={showDetailsBar}
                onSandboxSelection={handleSandboxSelection}
                onRegisterSnapshot={handleRegisterSnapshot}
                onRegisterRegionBridge={setSandboxRegionBridge}
                onRegisterExcalidrawBridge={setExcalidrawRegionBridge}
                renderDoc={viewerDoc}
                onAppearance={setAppBackground}
                onSaveShortcut={canEdit && editing ? guardedSave : undefined}
                onEditContent={isBoard ? saveBoardInstant : (next) => setDraft(next)}
                collab={
                  isCollab && editing && me?.authenticated
                    ? {
                        editable: Boolean(canEdit),
                        user: collabUser,
                        onAccessRevoked: () => setRevoked(true),
                        onReadOnly: () => toast({ title: 'An owner downgraded your role; this session is read-only now.', tone: 'warning' }),
                        onSelectionChange: handleSelectionChange,
                        onCommentPosted: () => void refreshCommentsOnly(artifact.slug),
                        onSave: () => void saveNamedVersion(),
                        saving: snapshotState === 'saving',
                        onDone: exitEditMode,
                      }
                    : undefined
                }
              />
            </ViewerErrorBoundary>
          )}
        </div>
        )}

        {/* Open proposals callout: one line of context below the canvas, hidden in Focus mode. */}
        {!focusMode && latestOpenProposal !== null ? (
          <button
            type="button"
            onClick={() => setProposalsOpen(true)}
            className="workspace-review-callout"
            data-testid="workspace-review-callout"
            data-print-hide
          >
            <StatusPill state="review" />
            <span className="workspace-review-callout__text">
              <span className="workspace-review-callout__title">{latestOpenProposal.title}</span>
              <span className="workspace-review-callout__meta">
                {latestOpenProposal.author_email ?? latestOpenProposal.author_via} · Compare before publishing
              </span>
            </span>
            <ArrowRight className="workspace-review-callout__arrow" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {/* Right context pane: Comments and History share one segmented switch with a direct hide button. */}
      {paneOpen && !artifact.public && sideRail?.target
        ? createPortal(
            <div className="workspace-pane" data-testid="workspace-pane">
              <div className="workspace-pane__bar">
                <SegmentedSwitch
                  label="Artifact context"
                  value={paneTab}
                  onChange={showPane}
                  options={[
                    { value: 'comments', label: `Comments ${openCommentsCount}`, icon: MessageSquare },
                    { value: 'history', label: 'History', icon: History },
                  ]}
                />
                <button
                  type="button"
                  onClick={() => sideRail?.close()}
                  aria-label="Close comments and history pane"
                  title="Close (c)"
                  data-testid="pane-hide-button"
                  data-touch-target
                  className="btn btn-ghost btn-icon workspace-pane__hide"
                >
                  <X aria-hidden="true" />
                </button>
              </div>
              {paneTab === 'comments' ? (
                <Suspense fallback={<div className="p-4 text-xs text-[var(--color-muted)]">Loading comments…</div>}>
                  <CommentRail
                    slug={artifact.slug}
                    comments={allComments}
                    canComment={Boolean(canComment)}
                    canReact={!artifact.public}
                    canCancelAnyRun={canCancelAnyRun}
                    currentUserEmail={me?.user?.email}
                    isArtifactOwner={Boolean(artifact.owned)}
                    agentProgress={Object.values(agentProgress)}
                    focusCommentId={focusCommentId}
                    hoveredCommentId={hoveredCommentId}
                    onHoverComment={setHoveredCommentId}
                    onChange={() => {
                      lastAnchorRef.current = null;
                      void refreshCommentsOnly(artifact.slug);
                    }}
                    getAnchor={() => currentAnchor(version.type)}
                    onJump={jump}
                  />
                </Suspense>
              ) : (
                <HistoryPane
                  slug={artifact.slug}
                  versions={versions}
                  currentVersion={version.version}
                  handoffPrompt={historyPrompt}
                />
              )}
            </div>,
            sideRail.target,
          )
        : null}

      <Dialog.Root open={pendingOpen} onOpenChange={setPendingOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/30" />
          <Dialog.Content
            {...pendingEditFocus}
            aria-labelledby="pending-edits-heading"
            data-testid="pending-edits"
            className="curio-drawer-in-right curio-overlay-shadow fixed inset-y-0 right-0 z-50 flex w-[min(28rem,100vw)] flex-col border-l border-[var(--color-line-strong)] bg-[var(--color-surface)] text-sm text-[var(--color-ink)] outline-none"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--color-line)] px-4 py-3">
              <Dialog.Title id="pending-edits-heading" className="font-mono text-sm font-medium text-[var(--color-ink)]">
                Edit requests for the next agent
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close edit requests drawer"
                  className="border border-[var(--color-line)] px-2 py-1 font-mono text-xs text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                >
                  Close
                </button>
              </Dialog.Close>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
                <span>
                  {pendingAnchor
                    ? `Anchored to ${describeAnchor(pendingAnchor)}`
                    : pendingTargetFile
                      ? `Targeting ${pendingTargetFile}`
                      : 'Targeting whole artifact (optional: select text to anchor)'}
                </span>
                <button
                  type="button"
                  onClick={() => setPendingAnchor(currentAnchor(version.type))}
                  className="curio-control-sm ml-auto inline-flex items-center border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
                >
                  Use current selection
                </button>
              </div>
              {versionFileNames.length > 0 ? (
                <div className="flex items-center gap-2 text-xs">
                  <label htmlFor="pending-target-file" className="font-mono text-[11px] text-[var(--color-muted)]">
                    File
                  </label>
                  <CurioSelect
                    id="pending-target-file"
                    aria-label="Target file"
                    value={pendingTargetFile}
                    onChange={(val) => setPendingTargetFile(val)}
                    options={[
                      { value: '', label: 'Whole artifact' },
                      ...versionFileNames.map((file) => ({ value: file, label: file })),
                    ]}
                    size="sm"
                    className="flex-1 font-mono"
                  />
                </div>
              ) : null}

              <ul className="divide-y divide-[var(--color-line)] border border-[var(--color-line)]">
                {pendingRequests.map((request) => (
                  <li key={request.id} className="space-y-1.5 p-3 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPendingOpen(false);
                          jump(request.anchor);
                        }}
                        className="max-w-[75%] truncate border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)] underline decoration-dotted"
                      >
                        ↳ {describeAnchor(request.anchor)}
                      </button>
                      <button
                        type="button"
                        onClick={() => void dismissPendingEdit(request.id)}
                        className="shrink-0 text-xs text-[var(--color-danger)] underline"
                      >
                        Dismiss
                      </button>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[var(--color-ink)]">{request.instruction}</p>
                    <p className="text-xs text-[var(--color-muted)]">
                      {request.created_by_email ?? 'someone'} · “{request.excerpt.slice(0, 60)}”
                    </p>
                  </li>
                ))}
                {pendingRequests.length === 0 ? (
                  <li className="p-3 text-sm text-[var(--color-muted)]">No open edit requests.</li>
                ) : null}
              </ul>
            </div>

            <div className="border-t border-[var(--color-line)] bg-[var(--color-surface)] p-4">
              <label className="block text-xs font-medium text-[var(--color-ink)]" htmlFor="pending-instruction">
                What should the agent change?
              </label>
              <textarea
                id="pending-instruction"
                value={pendingInstruction}
                onFocus={() => {
                  if (!pendingAnchor) setPendingAnchor(currentAnchor(version.type));
                }}
                onChange={(event) => {
                  if (!pendingAnchor) setPendingAnchor(currentAnchor(version.type));
                  setPendingInstruction(event.target.value);
                }}
                rows={3}
                className="mt-1.5 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-2 text-sm text-[var(--color-ink)]"
                placeholder="e.g. Rewrite this paragraph for a non-technical audience."
              />
              <button
                type="button"
                onClick={() => void submitPendingEdit()}
                className="mt-2 w-full border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Queue edit request
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {maxVersionsOpen ? (
        <Suspense fallback={null}>
          <MaxVersionsDialog
            open={maxVersionsOpen}
            onOpenChange={setMaxVersionsOpen}
            slug={artifact.slug}
            title={artifact.title}
            currentVersionCount={versions.length || artifact.current_version}
            maxVersions={artifact.max_versions ?? null}
            effectiveMaxVersions={artifact.effective_max_versions ?? 5}
            onUpdated={(result) => {
              setArtifact((current) =>
                current
                  ? {
                      ...current,
                      max_versions: result.max_versions,
                      effective_max_versions: result.effective_max_versions,
                    }
                  : current,
              );
              void load();
              toast({
                title:
                  result.truncated_versions.length > 0
                    ? `Version limit set to ${result.effective_max_versions} (truncated ${result.truncated_versions.length} older version(s)).`
                    : `Version limit set to ${result.effective_max_versions}.`,
                tone: 'success',
              });
            }}
          />
        </Suspense>
      ) : null}

      {saveAsTemplateOpen ? (
        <Suspense fallback={null}>
          <SaveAsTemplateDialog
            open={saveAsTemplateOpen}
            onOpenChange={setSaveAsTemplateOpen}
            slug={artifact.slug}
            initialTitle={artifact.title}
            onCreated={(result) => {
              toast({
                title: `Saved "${result.title}" as a template.`,
                tone: 'success',
              });
            }}
          />
        </Suspense>
      ) : null}

      {/* Unsaved-edit guard: leaving Edit mode with a draft that differs from the current version. */}
      <Dialog.Root
        open={unsavedDialogOpen}
        onOpenChange={(open) => {
          // Dismissed with Keep editing: forget the link the guard intercepted.
          if (!open) clearPendingNavigation();
          setUnsavedDialogOpen(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            {...unsavedEditsFocus}
            data-testid="unsaved-edits-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Unsaved changes
            </Dialog.Title>
            <Dialog.Description className="mt-1.5 text-xs text-[var(--color-muted)]">
              Your edits haven&rsquo;t been saved as a new version yet. Leaving edit mode without saving
              will discard them.
            </Dialog.Description>
            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  data-testid="unsaved-keep-editing"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
                >
                  Keep editing
                </button>
              </Dialog.Close>
              <button
                type="button"
                onClick={performExitEditMode}
                data-testid="unsaved-discard"
                className="border border-[var(--color-danger)] px-3 py-1.5 text-xs font-medium text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]"
              >
                Discard changes
              </button>
              <button
                type="button"
                onClick={() => {
                  setUnsavedDialogOpen(false);
                  guardedSave();
                }}
                disabled={saveState === 'saving' || draftJsonError !== null}
                data-testid="unsaved-save-exit"
                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50"
              >
                {saveState === 'saving' ? 'Saving…' : 'Save &amp; exit'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={deleteConfirmOpen}
        onOpenChange={(next) => {
          if (!deleting) {
            setDeleteConfirmOpen(next);
            if (!next) setDeletePermanent(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            {...deleteArtifactFocus}
            data-testid="delete-artifact-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Delete artifact
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
              Delete <span className="font-medium text-[var(--color-ink)]">&ldquo;{artifact.title}&rdquo;</span>? By default it moves to the soft-delete grace window before permanent removal.
            </Dialog.Description>
            <label className="mt-4 flex cursor-pointer items-start gap-2 border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2.5 text-xs">
              <input
                type="checkbox"
                checked={deletePermanent}
                onChange={(event) => setDeletePermanent(event.target.checked)}
                data-testid="delete-permanent-checkbox"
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
                  disabled={deleting}
                  data-testid="delete-artifact-cancel"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void deleteCurrentArtifact()}
                data-testid="delete-artifact-confirm"
                className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : deletePermanent ? 'Delete permanently' : 'Delete artifact'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* M25: unified activity timeline. */}
      {activityOpen ? (
        <Suspense fallback={null}>
          <ActivityDrawer slug={artifact.slug} open={activityOpen} onOpenChange={setActivityOpen} />
        </Suspense>
      ) : null}

      {/* M24: proposals review drawer is rendered by the in-page review view above. */}

      {/* UI-UX U5: the Inspect / trust drawer (i). */}
      {inspectOpen ? (
        <Suspense fallback={null}>
          <InspectDrawer
            open={inspectOpen}
            onOpenChange={setInspectOpen}
            artifact={artifact}
            version={version}
            folders={folders}
            renderMode={viewerDoc?.mode ?? null}
            onMoveToFolder={(folderId) => void moveToFolder(folderId)}
            onRefreshChanged={() => {
              void api
                .refreshSchedule(slug)
                .then((result) => setRefreshSchedule((current) => reconcileRefreshSchedule(result.schedule, current)))
                .catch(() => setRefreshSchedule(null));
            }}
          />
        </Suspense>
      ) : null}

      {/* UI-UX U5: floating exit pill docked bottom-right so it never covers the top-right outline or formatting rail. */}
      {focusMode ? (
        <button
          type="button"
          onClick={exitFocusMode}
          data-testid="exit-focus"
          className="curio-overlay-shadow fixed bottom-5 right-5 z-40 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-2 font-mono text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
        >
          Exit focus (Esc)
        </button>
      ) : null}
    </div>
  );
}
