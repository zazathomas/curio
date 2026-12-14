import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TOUCH_QUERY } from '../lib/touch';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileDown,
  FolderInput,
  GitFork,
  GitPullRequest,
  History,
  Home,
  Info,
  LayoutTemplate,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  MonitorCheck,
  Pencil,
  RefreshCw,
  Share2,
  Star,
  Tag,
  Terminal,
  Trash2,
  Users,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CommentAnchorView,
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
import { deriveAnchor, describeAnchor, jumpToAnchor } from '../lib/anchors';
import { ViewerSwitch } from '../components/viewers';
import { useArtifactHeader, useMediaQuery, useSideRail } from '../components/Layout';
import { ToolbarButton, ToolbarOverflowMenu, ToolbarPrimaryButton, type ToolbarMenuItem } from '../components/ArtifactToolbar';
import './artifact/workspace.css';
import { useCommands, type CommandAction } from '../components/CommandPalette';
import { useToast } from '../components/ToastProvider';
import { useAnnounce } from '../components/LiveAnnouncer';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect, type CurioSelectOption } from '../components/CurioSelect';
import { isTypingTarget } from '../lib/keyboard';
import { continueInAgentPrompt, copyToClipboard } from '../lib/handoff';
import { parseReviewTarget } from '../lib/reviewTargets';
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
const COLLAB_TYPES = new Set([
  'text/markdown',
  'application/vnd.curio.slides',
  'application/vnd.excalidraw+json',
]);

/** Types whose PDF/PNG exports are captured from the live sandboxed preview (EX-2). */
const SNAPSHOT_EXPORT_TYPES = new Set(['application/vnd.curio.react', 'text/html']);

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
  /* UI-UX U2: comments live in the app's side rail (inline aside on lg+, drawer below). */
  const sideRail = useSideRail();
  /* Refined toolbar placement: phones keep history, review and Share in the row and group
     the rest behind one labelled menu; `lg` gains the full review row including checks. */
  const isWideToolbar = useMediaQuery('(min-width: 1024px)');
  const touch = useMediaQuery(TOUCH_QUERY);
  const tabletWidth = useMediaQuery('(min-width: 600px) and (max-width: 1279.98px)');
  const tablet = touch && tabletWidth;
  const isCompactToolbar = !useMediaQuery('(min-width: 768px)') && !tablet;
  const fullControls = isWideToolbar && !tablet;
  const commentsOpen = sideRail !== null && sideRail.isOpen && sideRail.owner === 'artifact:comments';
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
    proposalTargetId,
    setProposalTargetId,
    refreshCommentsOnly,
  } = commentsState;
  const [shareOpen, setShareOpen] = useState(false);
  /* M24: staged proposals drawer (also reachable via ?proposals=1 from agents). */
  /* M24: staged proposals drawer (also reachable via ?proposals=1 from agents). */
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalCount, setProposalCount] = useState(0);
  const [canPropose, setCanPropose] = useState(false);
  /* M25: unified activity timeline drawer. */
  const [activityOpen, setActivityOpen] = useState(false);
  /* M28: living dashboard refresh state. */
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNowTick, setRefreshNowTick] = useState<number>(() => Date.now());
  const [proposeIntent, setProposeIntent] = useState(false);
  /* UI-UX U4: the gallery row menu deep-links with ?share=1 to open the share dialog. */
  useEffect(() => {
    if (searchParams.get('share') !== '1') return;
    // Drop only this flag, reading the latest params so a concurrent ?card= update is never lost.
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('share');
        return next;
      },
      { replace: true },
    );
    setShareOpen(true);
  }, [searchParams, setSearchParams]);
  /* M24: agent tool results link to `?proposals=1` so the reviewer lands on the diff. */
  useEffect(() => {
    if (searchParams.get('proposals') !== '1') return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('proposals');
        return next;
      },
      { replace: true },
    );
    setProposalsOpen(true);
  }, [searchParams, setSearchParams]);
  /* UI-UX U5: Focus / full-screen mode and the Inspect drawer. */
  const [focusOverride, setFocusMode] = useState<boolean | null>(null);
  const [savingFocusDefault, setSavingFocusDefault] = useState(false);
  const focusMode = focusOverride ?? (artifact?.focus_mode_default === true);
  // The viewer's override lasts only for this open artifact version, not for the next visit.
  useEffect(() => setFocusMode(null), [slug, requestedVersion]);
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
  // EX-2: the sandboxed HTML/React frame registers its snapshot capturer here once connected.
  const snapshotCapturerRef = useRef<(() => Promise<SandboxSnapshot>) | null>(null);
  const handleRegisterSnapshot = useCallback((capture: (() => Promise<SandboxSnapshot>) | null) => {
    snapshotCapturerRef.current = capture;
  }, []);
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
      setCanPropose(result.can_propose);
    } catch {
      // Viewers without read access (or anonymous public-link visitors) have no proposals.
      setProposalCount(0);
      setCanPropose(false);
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
  const checksMenuStatus = browserChecks.view
    ? browserChecks.view.enabled
      ? checkStatusLabel(browserChecks.view.status)
      : 'Disabled'
    : '';

  const loader = useViewerLoader({
    slug,
    requestedVersion,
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
    toast,
    announce,
  });
  const {
    hasUnsavedChanges,
    exitEditMode,
    performExitEditMode,
    toggleRawSource,
    save,
    saveNamedVersion,
    saveBoardInstant,
    reloadToLatest,
    refreshAfterReconnect,
  } = editorActions;

  const canSubscribeEvents = Boolean(me?.authenticated || artifact?.public);
  const { agentProgress, preview } = useArtifactLiveEvents({
    slug,
    enabled: canSubscribeEvents,
    previewVersion: isCollab && me?.authenticated && artifact?.role && artifact.slug === slug &&
      requestedVersion === undefined && !editing && !rawOpen && !error && !revoked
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
    setCanPropose(false);
    setProposalsOpen(false);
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

  /* UI-UX U5 single-key shortcuts (f/c/i/e) — never while typing in a control. */
  const isEditableType = Boolean(
    version && (COLLAB_TYPES.has(version.type) || version.type === 'text/csv'),
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      switch (event.key) {
        case 'f':
          event.preventDefault();
          if (focusMode) exitFocusMode();
          else setFocusMode(true);
          break;
        case 'c':
          if (!artifact || artifact.public) return;
          event.preventDefault();
          if (commentsOpen) sideRail?.close();
          else sideRail?.open('Comments', 'artifact:comments');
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
          // Esc first dismisses open dialogs; only then exits focus mode.
          if (focusMode && !document.querySelector('[role="dialog"]')) {
            exitFocusMode();
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [artifact, version, commentsOpen, sideRail, canEdit, isEditableType, editing, focusMode, exitFocusMode, exitEditMode, setEditing]);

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

  const toggleStar = async (): Promise<void> => {
    if (!artifact) return;
    try {
      await api.star(artifact.slug, !artifact.starred);
      setArtifact({ ...artifact, starred: !artifact.starred });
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
      window.location.assign(`/a/${result.slug}`);
    } catch (err) {
      toast({ title: err instanceof ApiError ? err.message : 'Could not fork this artifact.', tone: 'danger' });
    }
  };

  /** LC-7: copy an owned artifact (content plus uploaded assets) into a new artifact. */
  const duplicate = async (): Promise<void> => {
    if (!artifact) return;
    try {
      const result = await api.duplicateArtifact(artifact.slug);
      window.location.assign(`/a/${result.slug}`);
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
    const onSelectionChange = (): void => {
      const anchor = liveAnchor(version?.type);
      if (anchor) lastAnchorRef.current = anchor;
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [liveAnchor, version?.type]);

  const jump = (anchor: CommentAnchorView): void => {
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
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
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
        run: () => (commentsOpen ? sideRail?.close() : sideRail?.open('Comments', 'artifact:comments')),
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
      (COLLAB_TYPES.has(version.type) || version.type === 'text/csv')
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
  }, [artifact, version, commentsOpen, sideRail, canEdit, canInvite, editing, focusMode, exitFocusMode, exitEditMode, setEditing, pdfPreset]);
  useCommands(commandActions);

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
      <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-8 text-sm text-[var(--color-muted)]" role="status">
        Loading artifact…
      </div>
    );
  }

  // Task boards persist card moves and edits immediately without modal Edit -> Save mode.
  // Raw source editing covers the direct-source types plus single-file HTML/React; explicit Edit mode
  // remains limited to the inline editors (Markdown slides, Excalidraw, CSV).
  const isEditable = isCollab || version.type === 'text/csv' || isSandboxViewer(version.type);
  const isInlineEditable = isCollab || version.type === 'text/csv';
  // The descriptor preserves exact-version file names without bundle bodies; a loaded source
  // version already has them directly.
  const versionFileNames =
    version.files && Object.keys(version.files).length > 0 ? Object.keys(version.files) : viewerFiles;
  const collabUser = {
    name: me?.user?.email ?? 'viewer',
    color: presenceColor(me?.user?.email ?? 'viewer'),
  };

  const folderName = folders.find((folder) => folder.id === artifact.folder_id)?.name ?? null;
  const folderOptions = (() => {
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
  })();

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

  const openCommentsCount = allComments.filter((comment) => comment.resolved_at === null).length;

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

  /* Secondary workspace controls that do not fit the row at the current width. They stay
     fully reachable in one labelled menu, never dropped, and each keeps its original hook. */
  const toolbarOverflowItems: ToolbarMenuItem[] = [
    ...(isCompactToolbar && canEdit && isInlineEditable
      ? [
          {
            key: 'edit',
            label: editing ? 'Done editing' : 'Edit artifact',
            icon: <Pencil className="h-4 w-4" aria-hidden="true" />,
            testId: editing ? 'exit-edit-mode' : 'enter-edit-mode',
            onSelect: () => (editing ? exitEditMode() : setEditing(true)),
          },
        ]
      : []),
    ...(!fullControls && canComment && !artifact.public
      ? [
          {
            key: 'edit-requests',
            label: 'Edit requests',
            icon: <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />,
            testId: 'request-edit',
            count: pendingRequests.length,
            pressed: pendingOpen,
            onSelect: () => (pendingOpen ? setPendingOpen(false) : openPendingComposer()),
          },
        ]
      : []),
    ...(!fullControls && checksAvailable
      ? [
          {
            key: 'checks',
            label: 'Browser checks',
            icon: <MonitorCheck className="h-4 w-4" aria-hidden="true" />,
            testId: 'checks-button',
            pressed: checksOpen,
            onSelect: () => setChecksOpen((open) => !open),
          },
        ]
      : []),
    ...(isCompactToolbar
      ? [
          {
            key: 'focus',
            label: focusMode ? 'Exit focus mode' : 'Focus mode',
            icon: <Maximize2 className="h-4 w-4" aria-hidden="true" />,
            onSelect: () => (focusMode ? exitFocusMode() : setFocusMode(true)),
          },
        ]
      : []),
  ];

  const activityControl = (
    <ToolbarButton
      label="Activity"
      title="Activity timeline"
      icon={<Activity className="h-3.5 w-3.5" aria-hidden="true" />}
      text="Activity"
      wideLabel
      testId="activity-button"
      pressed={activityOpen}
      onClick={() => setActivityOpen(true)}
    />
  );
  const moreControl = toolbarOverflowItems.length > 0 ? (
    <ToolbarOverflowMenu label="More workspace actions" testId="artifact-more-menu" items={toolbarOverflowItems} />
  ) : null;

  /** Keep a separate title row on narrow screens, including at increased zoom. */
  const topBarContent = (
    <div className="workspace-toolbar" data-print-hide data-artifact-toolbar data-tablet={tablet || undefined}>
      {/* Library return: the artifact always leads back to the gallery in one action. */}
      <Link
        to="/"
        aria-label="Back to gallery"
        title={folderName ? `Back to gallery (${folderName})` : 'Back to gallery'}
        data-testid="workspace-library-link"
        data-touch-target
        className="workspace-toolbar__control workspace-toolbar__library"
      >
        <Home className="h-4 w-4" aria-hidden="true" />
      </Link>

      {/* Title + version: one truncating line; every secondary artifact action stays behind
          the chevron so a long title can never push the review row out of reach. */}
      <DropdownMenu.Root open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
        <div className="workspace-toolbar__title-group">
          <h1
            className="workspace-toolbar__title"
            title={artifact.title}
            onClick={() => setActionsMenuOpen((open) => !open)}
          >
            {artifact.icon ? <span aria-hidden="true" className="shrink-0">{artifact.icon}</span> : null}
            <span className="workspace-toolbar__title-text">{artifact.title}</span>
          </h1>
          {/* The full version picker takes over at lg. */}
          {!isWideToolbar ? (
            <span className="workspace-toolbar__version-chip" data-testid="workspace-version">
              v{version.version}
            </span>
          ) : null}
          <DropdownMenu.Trigger
            className="workspace-toolbar__menu-trigger"
            aria-label="More artifact actions"
            data-testid="artifact-actions-menu"
          >
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          </DropdownMenu.Trigger>
        </div>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="start"
            sideOffset={6}
            className="curio-overlay-shadow z-50 w-64 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1.5 text-sm"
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

            {/* Group 1: Share, Export, Download, Agent handoff */}
            <div className="py-1">
              {/* Discoverable right before sharing: findings never gate the share. */}
              {checksAvailable ? (
                <DropdownMenu.Item
                  onSelect={() => setChecksOpen(true)}
                  data-testid="browser-checks-menu-item"
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <MonitorCheck className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Browser checks…</span>
                  <span className="ml-auto font-mono text-[11px] text-[var(--color-muted)]" data-testid="browser-checks-menu-status">
                    {checksMenuStatus}
                  </span>
                </DropdownMenu.Item>
              ) : null}
              {canInvite ? (
                <DropdownMenu.Item
                  onSelect={() => setShareOpen(true)}
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <Share2 className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Share</span>
                </DropdownMenu.Item>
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
                      { value: 'raw', label: 'Raw' },
                    ]}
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
                    className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 font-mono text-xs text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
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
              <DropdownMenu.Item
                onSelect={() => void toggleStar()}
                className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <Star
                  className={`h-4 w-4 ${artifact.starred ? 'fill-current text-[var(--color-warning)]' : 'text-[var(--color-muted)]'}`}
                  aria-hidden="true"
                />
                <span>{artifact.starred ? 'Unstar' : 'Star'}</span>
              </DropdownMenu.Item>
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
                      sideOffset={4}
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
                <DropdownMenu.Item
                  onSelect={() => toggleRawSource()}
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                >
                  <Code2 className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>{rawOpen ? 'Hide raw source' : 'Raw source + preview'}</span>
                </DropdownMenu.Item>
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
              <DropdownMenu.Item
                onSelect={() => (focusMode ? exitFocusMode() : setFocusMode(true))}
                className="flex cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
              >
                <span className="flex items-center gap-2.5">
                  <Maximize2 className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>{focusMode ? 'Exit focus mode' : 'Focus mode'}</span>
                </span>
                <kbd className="font-mono text-[11px] text-[var(--color-muted)]">f</kbd>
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
              {!artifact.public && canComment ? (
                <DropdownMenu.Item
                  onSelect={() => (pendingOpen ? setPendingOpen(false) : openPendingComposer())}
                  className="flex cursor-pointer items-center justify-between gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] sm:hidden"
                >
                  <span className="flex items-center gap-2.5">
                    <MessageSquarePlus className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                    <span>Edit requests</span>
                  </span>
                  {pendingRequests.length > 0 ? (
                    <span className="font-mono text-[11px] text-[var(--color-muted)]">({pendingRequests.length})</span>
                  ) : null}
                </DropdownMenu.Item>
              ) : null}
              {canPropose && !canEdit ? (
                <DropdownMenu.Item
                  onSelect={() => {
                    setProposeIntent(true);
                    setProposalsOpen(true);
                  }}
                  className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] sm:hidden"
                >
                  <GitPullRequest className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>Propose edit</span>
                </DropdownMenu.Item>
              ) : null}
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
      </DropdownMenu.Root>

      {/* Custom version picker dropdown (matching artifact actions dropdown) */}
      <div className="hidden items-center gap-1.5 lg:flex">
        <span className="font-mono text-xs text-[var(--color-muted)]">·</span>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              aria-label="Select version"
              data-testid="version-select-trigger"
              className="inline-flex h-8 max-w-52 items-center gap-1.5 border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 font-mono text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
            >
              <span className="shrink-0 font-medium text-[var(--color-ink)]">v{version.version}</span>
              {version.change_note ? (
                <span className="truncate text-[var(--color-muted)]">— {version.change_note}</span>
              ) : null}
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="start"
              sideOffset={6}
              data-testid="version-select-menu"
              className="curio-overlay-shadow z-50 max-h-80 w-72 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm"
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
                        if (!active) window.location.assign(`/a/${artifact.slug}/v/${option.version}`);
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
        {liveVersion !== null ? (
          <button
            type="button"
            onClick={() => {
              if (hasUnsavedChanges) {
                setUnsavedDialogOpen(true);
              } else if (isHistoricalVersion) {
                navigate(`/a/${artifact.slug}`);
              } else {
                void reloadToLatest();
              }
            }}
            className="inline-flex h-8 items-center gap-1.5 border border-[var(--color-info)] bg-[var(--color-info-soft)] px-2 font-mono text-xs text-[var(--color-info)]"
            data-testid="live-badge"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            v{liveVersion}
          </button>
        ) : null}
      </div>

      {/* Review row: Edit, history, review, focus and the primary Share action stay in reach.
          Phones keep history/review/Share direct and group the rest behind one labelled
          overflow menu, so a long title never hides a required workflow. */}
      {isCompactToolbar && activityControl}
      {(isCompactToolbar || tablet) && moreControl}
      <div className="workspace-toolbar__actions">
        {!isCompactToolbar && canEdit && isInlineEditable ? (
          editing ? (
            <ToolbarPrimaryButton
              label="Done"
              icon={<Check className="h-3.5 w-3.5" aria-hidden="true" />}
              text="Done"
              testId="exit-edit-mode"
              onClick={exitEditMode}
            />
          ) : (
            <ToolbarButton
              label="Edit"
              title="Edit artifact (e)"
              icon={<Pencil className="h-3.5 w-3.5" aria-hidden="true" />}
              text="Edit"
              testId="enter-edit-mode"
              disabled={sourceLoading}
              onClick={() => setEditing(true)}
            />
          )
        ) : null}

        {!isCompactToolbar && activityControl}
        <ToolbarButton
          label={proposalCount > 0 ? `Proposals (${proposalCount})` : 'Proposals'}
          icon={<GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />}
          text={isCompactToolbar || tablet ? 'Review' : 'Proposals'}
          count={proposalCount}
          testId="proposals-button"
          pressed={proposalsOpen}
          disabled={artifact.public}
          onClick={() => setProposalsOpen(true)}
        />

        {canPropose && !canEdit ? (
          <button
            type="button"
            onClick={() => {
              setProposeIntent(true);
              setProposalsOpen(true);
            }}
            className="hidden h-8 items-center gap-1.5 border border-[var(--color-line)] px-2.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] sm:inline-flex"
            data-testid="propose-edit"
            data-touch-target
          >
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
            Propose edit
          </button>
        ) : null}

        <span className="workspace-toolbar__divider" aria-hidden="true" />

        {fullControls ? (
          <ToolbarButton
            label={pendingRequests.length > 0 ? `Edit requests (${pendingRequests.length})` : 'Edit requests'}
            title="Edit requests"
            icon={<MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />}
            text="Edit requests"
            wideLabel
            count={pendingRequests.length}
            testId="request-edit"
            pressed={pendingOpen}
            disabled={artifact.public || !canComment}
            onClick={() => (pendingOpen ? setPendingOpen(false) : openPendingComposer())}
          />
        ) : null}

        {!artifact.public || canComment ? (
          <ToolbarButton
            label={openCommentsCount > 0 ? `Comments (${openCommentsCount})` : 'Comments'}
            title="Review comments (c)"
            icon={<MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />}
            text="Comments"
            count={openCommentsCount}
            testId="comments-button"
            pressed={commentsOpen}
            disabled={artifact.public}
            onClick={() =>
              commentsOpen ? sideRail?.close() : sideRail?.open('Comments', 'artifact:comments')
            }
          />
        ) : null}

        {fullControls && checksAvailable ? (
          <ToolbarButton
            label={
              browserChecks.view?.status
                ? `Checks (${checkStatusLabel(browserChecks.view.status)})`
                : 'Browser checks'
            }
            title="Browser checks: desktop and mobile previews"
            icon={<MonitorCheck className="h-3.5 w-3.5" aria-hidden="true" />}
            text="Checks"
            testId="checks-button"
            pressed={checksOpen}
            badge={
              browserChecks.view?.status ? (
                <span
                  aria-hidden="true"
                  data-testid="checks-status-dot"
                  className={`h-2 w-2 ${
                    browserChecks.view.status === 'pass'
                      ? 'bg-[var(--color-success)]'
                      : browserChecks.view.status === 'error'
                        ? 'bg-[var(--color-danger)]'
                        : 'bg-[var(--color-warning)]'
                  }`}
                />
              ) : undefined
            }
            onClick={() => setChecksOpen((open) => !open)}
          />
        ) : null}

        {!isCompactToolbar ? (
          <ToolbarButton
            label={focusMode ? 'Exit focus mode' : 'Focus mode'}
            title={focusMode ? 'Exit focus mode (f)' : 'Focus mode (f)'}
            icon={<Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
            text="Focus"
            wideLabel
            testId="toolbar-focus"
            pressed={focusMode}
            onClick={() => (focusMode ? exitFocusMode() : setFocusMode(true))}
          />
        ) : null}

        {!isCompactToolbar && !tablet && moreControl}

        {canInvite ? (
          <ToolbarPrimaryButton
            label="Share"
            icon={<Users className="h-3.5 w-3.5" aria-hidden="true" />}
            text="Share"
            testId="share-button"
            onClick={() => setShareOpen(true)}
          />
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="workspace-shell">
      {artifactHeader.target ? createPortal(topBarContent, artifactHeader.target) : topBarContent}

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
                    className="w-48 border border-[var(--color-line)] px-2 py-1"
                  />
                  <button
                    type="button"
                    onClick={() => void saveTags()}
                    className="border border-[var(--color-line)] px-2 py-1"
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
            onClick={() => void save()}
            disabled={saveState === 'saving'}
            className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
          >
            {saveState === 'saving' ? 'Saving…' : `Save as v${artifact.current_version + 1}`}
          </button>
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
              <div ref={viewerRef} data-artifact-canvas className="workspace-canvas">
                {checksPanel ?? (
                  <ViewerSwitch
                    artifact={artifact}
                    version={isCollab && !editing ? { ...version, content: draft } : version}
                    url={`${window.location.origin}/a/${artifact.slug}`}
                    maxDownloadBytes={MAX_DOWNLOAD_BYTES}
                    editing={isBoard ? Boolean(canEdit && !isHistoricalVersion) : editing}
                    draftContent={draft}
                    comments={allComments}
                    canComment={Boolean(canComment)}
                    onCommentPosted={isBoard ? () => void refreshCommentsOnly(artifact.slug) : () => void load()}
                    saveState={saveState}
                    agentProgress={Object.values(agentProgress)}
                    canReact={!artifact.public}
                    canCancelAnyRun={canCancelAnyRun}
                    currentUserEmail={me?.user?.email}
                    showSandboxStatus={showDetailsBar}
                    onSandboxSelection={handleSandboxSelection}
                    onRegisterSnapshot={handleRegisterSnapshot}
                    renderDoc={viewerDoc}
                    onEditContent={isBoard ? saveBoardInstant : (next) => setDraft(next)}
                    collab={
                      isCollab && editing && me?.authenticated
                        ? {
                            editable: Boolean(canEdit),
                            user: collabUser,
                            onAccessRevoked: () => setRevoked(true),
                            onReadOnly: () => toast({ title: 'An owner downgraded your role; this session is read-only now.', tone: 'warning' }),
                            onSelectionChange: handleSelectionChange,
                            onCommentPosted: () => void load(),
                            onSave: () => void saveNamedVersion(),
                            saving: snapshotState === 'saving',
                            onDone: exitEditMode,
                          }
                        : undefined
                    }
                  />
                )}
              </div>
            }
          />
        </Suspense>
      ) : (
        <div ref={viewerRef} data-artifact-canvas className="workspace-canvas">
          {preview !== null && preview !== version.content ? (
            <p className="px-3 py-1 text-xs text-[var(--color-muted)]" data-print-hide>Live edits · not yet published as a version</p>
          ) : null}
          {checksPanel ?? (
            <ViewerSwitch
              artifact={artifact}
              version={preview === null ? version : { ...version, content: preview }}
              url={`${window.location.origin}/a/${artifact.slug}`}
              maxDownloadBytes={MAX_DOWNLOAD_BYTES}
              editing={isBoard ? Boolean(canEdit && !isHistoricalVersion) : editing}
              draftContent={draft}
              comments={allComments}
              canComment={Boolean(canComment)}
              onCommentPosted={isBoard ? () => void refreshCommentsOnly(artifact.slug) : () => void load()}
              saveState={saveState}
              agentProgress={Object.values(agentProgress)}
              canReact={!artifact.public}
              canCancelAnyRun={canCancelAnyRun}
              currentUserEmail={me?.user?.email}
              showSandboxStatus={showDetailsBar}
              onSandboxSelection={handleSandboxSelection}
              onRegisterSnapshot={handleRegisterSnapshot}
              renderDoc={viewerDoc}
              onEditContent={isBoard ? saveBoardInstant : (next) => setDraft(next)}
              collab={
                isCollab && editing && me?.authenticated
                  ? {
                      editable: Boolean(canEdit),
                      user: collabUser,
                      onAccessRevoked: () => setRevoked(true),
                      onReadOnly: () => toast({ title: 'An owner downgraded your role; this session is read-only now.', tone: 'warning' }),
                      onSelectionChange: handleSelectionChange,
                      onCommentPosted: () => void load(),
                      onSave: () => void saveNamedVersion(),
                      saving: snapshotState === 'saving',
                      onDone: exitEditMode,
                    }
                  : undefined
              }
            />
          )}
        </div>
      )}

      {/* UI-UX U2: comments portal into the side rail (inline aside on lg+, drawer below) */}
      {commentsOpen && !artifact.public && sideRail?.target
        ? createPortal(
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
                onChange={() => {
                  lastAnchorRef.current = null;
                  if (isBoard) void refreshCommentsOnly(artifact.slug);
                  else void load();
                }}
                getAnchor={() => currentAnchor(version.type)}
                onJump={jump}
              />
            </Suspense>,
            sideRail.target,
          )
        : null}

      <Dialog.Root open={pendingOpen} onOpenChange={setPendingOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/30" />
          <Dialog.Content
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
                  className="ml-auto border border-[var(--color-line)] px-2 py-1 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]"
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

      {shareOpen && canInvite ? (
        <Suspense fallback={null}>
          <ShareDialog key={artifact.slug} artifact={artifact} onClose={() => setShareOpen(false)} />
        </Suspense>
      ) : null}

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
      <Dialog.Root open={unsavedDialogOpen} onOpenChange={setUnsavedDialogOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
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
                  void save();
                }}
                disabled={saveState === 'saving'}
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

      {/* M24: proposals review drawer. */}
      {proposalsOpen ? (
        <Suspense fallback={null}>
          <ProposalsDrawer
            key={artifact.slug}
            slug={artifact.slug}
            open={proposalsOpen}
            startInComposer={proposeIntent}
            targetProposalId={proposalTargetId}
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

      {/* UI-UX U5: the Inspect / trust drawer (i). */}
      {inspectOpen ? (
        <Suspense fallback={null}>
          <InspectDrawer
            open={inspectOpen}
            onOpenChange={setInspectOpen}
            artifact={artifact}
            version={version}
            folders={folders}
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

function RawSourceEditor({
  content,
  readOnly,
  onChange,
}: {
  content: string;
  readOnly: boolean;
  onChange: (next: string) => void;
}) {
  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="border-b border-[var(--color-line)] px-3 py-2 font-mono text-xs text-[var(--color-muted)]">
        Raw source {readOnly ? '(read-only)' : '(editing updates the preview on save)'}
      </div>
      <textarea
        aria-label="Artifact source"
        value={content}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        rows={20}
        spellCheck={false}
        className="w-full resize-y bg-[var(--color-code-bg)] px-3 py-2 font-mono text-xs text-[var(--color-code-ink)] outline-none"
      />
    </div>
  );
}
