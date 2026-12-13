import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  primeRenderDoc,
  clearRenderDocPrefetch,
  type AgentProgressPhase,
  type AgentRunLiveView,
  type ArtifactView,
  type CommentAnchorView,
  type CommentView,
  type ExportFormat,
  type FolderView,
  type MeResponse,
  type PendingEditRequestView,
  type RenderDoc,
  type VersionView,
} from '../lib/api';
import type { PdfExportOptions } from '@curio/shared/export';
import type { SandboxSnapshot } from '../lib/bridge';
import {
  applyRefreshStatusEvent,
  reconcileRefreshSchedule,
  type RefreshFreshnessInput,
  type RefreshStatusEvent,
} from '../lib/refresh';
import { RefreshFreshness } from '../components/RefreshFreshness';
import { BrowserChecks, useBrowserChecksView } from '../components/BrowserChecks';
import { checkStatusLabel } from '../lib/browserChecks';
import { deriveAnchor, describeAnchor, jumpToAnchor } from '../lib/anchors';
import { ViewerSwitch } from '../components/viewers';
import { useArtifactHeader, useSideRail } from '../components/Layout';
import { useCommands, type CommandAction } from '../components/CommandPalette';
import { useToast } from '../components/ToastProvider';
import { useAnnounce } from '../components/LiveAnnouncer';
import { ErrorPage } from '../components/ErrorPage';
import { CurioSelect, type CurioSelectOption } from '../components/CurioSelect';
import { isTypingTarget } from '../lib/keyboard';
import { continueInAgentPrompt, copyToClipboard } from '../lib/handoff';
import { commentsReadable, mergeCommentThread, parseReviewTarget, resolveCommentTarget } from '../lib/reviewTargets';
import { ViewerRequestGate, draftConflictsWithDescriptor, hasLocalDraft, isSandboxViewer, renderDocMatches } from '../lib/viewerLoad';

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
/** Live agent step feed: newest steps kept per active run (the feed is ephemeral). */
const AGENT_STEP_FEED_MAX = 50;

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

/**
 * Version history is for people with a role on the artifact. Anonymous public-link
 * viewers may only ever see the current version (AC-4), so their history request would
 * be denied — and a denial must never replace a page that loaded successfully.
 */
async function loadVersionList(slug: string, view: ArtifactView): Promise<VersionView[]> {
  if (view.role === null) return [];
  try {
    const list = await api.versions(slug);
    return list.versions;
  } catch {
    return [];
  }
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
  const [artifact, setArtifact] = useState<ArtifactView | null>(null);
  const [version, setVersion] = useState<VersionView | null>(null);
  /* Exact-version sandbox document delivered with the metadata (HTML/React only). */
  const [viewerDoc, setViewerDoc] = useState<RenderDoc | null>(null);
  /* Exact-version file names from the descriptor, preserved even when source is omitted. */
  const [viewerFiles, setViewerFiles] = useState<string[]>([]);
  const versionRef = useRef<VersionView | null>(null);
  versionRef.current = version;
  const [versions, setVersions] = useState<VersionView[]>([]);
  const [comments, setComments] = useState<CommentView[]>([]);
  /* UI-UX U2: comments live in the app's side rail (inline aside on lg+, drawer below). */
  const sideRail = useSideRail();
  const commentsOpen = sideRail !== null && sideRail.isOpen && sideRail.owner === 'artifact:comments';
  /* Exact review links: `?comment=<id>` reveals that comment, `?proposal=<id>` shows that diff. */
  const reviewTarget = useMemo(() => parseReviewTarget(searchParams), [searchParams]);
  const [focusCommentId, setFocusCommentId] = useState<string | null>(null);
  const [proposalTargetId, setProposalTargetId] = useState<string | null>(null);
  // Thread rows fetched for a linked comment beyond the loaded page. They are merged into the raw
  // page on every refresh (derived below), so the chain survives `comment_activity` refetches.
  const [linkedThread, setLinkedThread] = useState<CommentView[]>([]);
  const [revoked, setRevoked] = useState(false);
  /* Comments are readable only while the artifact is private and the viewer still has access
   * (CO-3). Rows a link fetched are dropped from every renderer the moment that stops holding,
   * before any reload confirms it. */
  const commentsAvailable = commentsReadable(artifact, revoked);
  const allComments = useMemo(
    () => (commentsAvailable ? mergeCommentThread(comments, linkedThread) : []),
    [comments, linkedThread, commentsAvailable],
  );
  const handledTargetRef = useRef<string | null>(null);
  // Sequence of link resolutions: a thread read applies only while it is still the newest request
  // for this artifact, so a target that was navigated away from, closed, or lost to a public link
  // can never land late and reopen.
  const reviewTargetSeqRef = useRef(0);
  const commentsRef = useRef<CommentView[]>([]);
  commentsRef.current = comments;
  const [shareOpen, setShareOpen] = useState(false);
  /* M24: staged proposals drawer (also reachable via ?proposals=1 from agents). */
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalCount, setProposalCount] = useState(0);
  const [canPropose, setCanPropose] = useState(false);
  /* M25: unified activity timeline drawer. */
  const [activityOpen, setActivityOpen] = useState(false);
  /* M28: living dashboard refresh state. */
  const [refreshSchedule, setRefreshSchedule] = useState<RefreshFreshnessInput | null>(null);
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
  /* Exact review links open the named item — never the first comment or proposal — once the
   * artifact (and so its role and comments) is on screen. A comment beyond the loaded page has
   * its thread fetched; a target that is gone is reported and nothing is opened in its place.
   * Each handling supersedes whatever the previous target still had in flight, and clears the
   * other surface's target so an old focus or pin never survives navigation. */
  useEffect(() => {
    if (!reviewTarget || !artifact) return;
    const key = `${artifact.slug}:${reviewTarget.kind}:${reviewTarget.id}`;
    if (handledTargetRef.current === key) return;
    handledTargetRef.current = key;
    const seq = ++reviewTargetSeqRef.current;
    if (reviewTarget.kind === 'proposal') {
      setFocusCommentId(null);
      setProposalTargetId(reviewTarget.id);
      setProposalsOpen(true);
      return;
    }
    setProposalTargetId(null);
    if (artifact.public) {
      toast({ title: 'Comments are disabled while this artifact has a public link.', tone: 'warning' });
      return;
    }
    sideRail?.open('Comments', 'artifact:comments');
    const targetSlug = artifact.slug;
    void resolveCommentTarget({
      slug: targetSlug,
      commentId: reviewTarget.id,
      loaded: commentsRef.current,
    }).then((result) => {
      if (activeSlugRef.current !== targetSlug || seq !== reviewTargetSeqRef.current) return;
      if (result.status === 'unavailable') {
        toast({ title: result.message, tone: 'warning' });
        return;
      }
      if (result.status === 'merged') {
        setLinkedThread((current) => mergeCommentThread(current, result.added));
      }
      setFocusCommentId(reviewTarget.id);
    });
  }, [reviewTarget, artifact, sideRail, toast]);

  // Closing the comments rail consumes the link: the focused comment is forgotten and a thread
  // read still in flight for it is dropped, so it never reopens on a later rail open.
  const railWasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = railWasOpenRef.current;
    railWasOpenRef.current = commentsOpen;
    if (commentsOpen || !wasOpen) return;
    reviewTargetSeqRef.current += 1;
    setFocusCommentId(null);
  }, [commentsOpen]);

  // Enabling the public link (CO-3) or losing access hides comments: every thread row a link
  // fetched is dropped, together with any read still in flight for one.
  const commentsWereAvailableRef = useRef(false);
  useEffect(() => {
    const wasAvailable = commentsWereAvailableRef.current;
    commentsWereAvailableRef.current = commentsAvailable;
    if (commentsAvailable || !wasAvailable) return;
    reviewTargetSeqRef.current += 1;
    setLinkedThread([]);
    setFocusCommentId(null);
  }, [commentsAvailable]);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [liveVersion, setLiveVersion] = useState<number | null>(null);
  const [editing, setEditingState] = useState(false);
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [conflict, setConflict] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const rawOpenRef = useRef(rawOpen);
  rawOpenRef.current = rawOpen;
  const [unsavedDialogOpen, setUnsavedDialogOpen] = useState(false);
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
  const activeSlugRef = useRef<string>(slug);
  activeSlugRef.current = slug;
  /* Bumped on every slug/version navigation so a save continuation cannot apply to a new view. */
  const navigationSeqRef = useRef(0);
  /* Dropping every response older than the newest navigation/reload is what keeps a stale
     descriptor or source read from repainting a different artifact or version. */
  const loadGateRef = useRef<ViewerRequestGate>(new ViewerRequestGate());
  /* Source reads are independent of the descriptor: editing or opening the raw pane must
     never invalidate the executable preview that is already on screen. */
  const sourceGateRef = useRef<ViewerRequestGate>(new ViewerRequestGate());
  const [sourceLoading, setSourceLoading] = useState(false);
  /** Close source surfaces without invalidating the descriptor load that is applying state. */
  const closeSourceSurface = useCallback((): void => {
    sourceGateRef.current.invalidate();
    setSourceLoading(false);
    setEditingState(false);
    setRawOpen(false);
    editingRef.current = false;
    rawOpenRef.current = false;
    draftRef.current = '';
    setDraft('');
  }, []);
  /** Stop accepting outstanding reads and close source surfaces after navigation or revocation. */
  const invalidateViewerReads = useCallback((): void => {
    loadGateRef.current.invalidate();
    closeSourceSurface();
  }, [closeSourceSurface]);
  const boardSaveTimerRef = useRef<number | null>(null);
  const boardVersionRef = useRef<number>(1);
  const boardInFlightRef = useRef<boolean>(false);
  const boardPendingContentRef = useRef<string | null>(null);
  const boardDirtyRef = useRef<boolean>(false);
  const isBoardRef = useRef<boolean>(false);
  const isHistoricalVersionRef = useRef<boolean>(false);
  const [deleting, setDeleting] = useState(false);
  const [folders, setFolders] = useState<FolderView[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [snapshotState, setSnapshotState] = useState<'idle' | 'saving'>('idle');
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
  const eventSourceRef = useRef<EventSource | null>(null);
  const [agentProgress, setAgentProgress] = useState<Record<string, AgentRunLiveView>>({});
  const agentProgressTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Editors can edit directly by default unless the artifact requires proposals (owner & co-owner always edit directly).
  const canEdit = useMemo(
    () =>
      artifact?.role === 'owner' ||
      artifact?.role === 'co_owner' ||
      (artifact?.role === 'editor' && !artifact?.agent_proposal_lock),
    [artifact?.role, artifact?.agent_proposal_lock],
  );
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
  isBoardRef.current = isBoard;
  isHistoricalVersionRef.current = isHistoricalVersion;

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

  /* Monotonic sequence for comment fetches: responses apply only if they are still the newest
     request for this slug, so an older in-flight `api.comments` result can never clobber fresher
     reactions, replies, or run summaries. */
  const commentsRequestSeqRef = useRef(0);

  const refreshCommentsOnly = useCallback(async (targetSlug: string): Promise<void> => {
    if (!targetSlug) return;
    const seq = ++commentsRequestSeqRef.current;
    try {
      const result = await api.comments(targetSlug);
      if (activeSlugRef.current !== targetSlug || seq !== commentsRequestSeqRef.current) return;
      setComments(result.comments);
    } catch {
      /* ignore transient comment refresh errors */
    }
  }, []);

  /**
   * Fetch authored source only when an action needs it (raw source, edit). The descriptor
   * already supplies it for source-driven viewers, so this is a no-op there and for any
   * executable whose metadata carried no source. The exact version is bound on both sides:
   * a response for another version is dropped instead of replacing the draft.
   */
  const ensureViewerSource = useCallback(async (): Promise<boolean> => {
    const current = versionRef.current;
    const currentArtifact = artifact;
    if (!current || !currentArtifact) return false;
    if (current.content !== null) return true;
    if (current.files !== null) {
      toast({ title: 'Raw source editing is available for single-file artifacts.', tone: 'warning' });
      return false;
    }
    const targetSlug = currentArtifact.slug;
    const targetVersion = current.version;
    const gate = sourceGateRef.current;
    const sequence = gate.next();
    setSourceLoading(true);
    try {
      const full = await api.getArtifact(targetSlug, { version: targetVersion });
      if (
        !gate.isCurrent(sequence) ||
        activeSlugRef.current !== targetSlug ||
        versionRef.current?.version !== targetVersion ||
        full.version?.version !== targetVersion
      ) {
        return false;
      }
      setArtifact(full);
      setVersion(full.version);
      setViewerFiles(full.version?.files ? Object.keys(full.version.files) : []);
      setDraft(full.version?.content ?? '');
      draftRef.current = full.version?.content ?? '';
      if (full.version?.content === null) {
        toast({ title: 'Raw source editing is available for single-file artifacts.', tone: 'warning' });
        return false;
      }
      return true;
    } catch (err) {
      if (gate.isCurrent(sequence) && activeSlugRef.current === targetSlug) {
        toast({
          title: err instanceof ApiError ? err.message : 'Could not load this version’s source.',
          tone: 'danger',
        });
      }
      return false;
    } finally {
      if (gate.isCurrent(sequence)) setSourceLoading(false);
    }
  }, [artifact, toast]);

  /**
   * Enter edit mode only after the exact version's source is present. Every existing
   * `setEditing(true)` path (header button, `e` shortcut, command palette, raw pane) therefore
   * opens on real text rather than a blank draft; exits remain synchronous.
   */
  const setEditing = useCallback(
    (next: boolean): void => {
      if (!next) {
        setEditingState(false);
        return;
      }
      void ensureViewerSource().then((ready) => {
        if (ready) setEditingState(true);
      });
    },
    [ensureViewerSource],
  );

  const load = useCallback(async (options: { live?: boolean; saved?: { version: number; content: string } } = {}) => {
    if (!slug) return;
    const targetSlug = slug;
    // Pin the acknowledgement, not whatever another writer may publish before this GET.
    const targetVersion = options.saved?.version ?? requestedVersion;
    const gate = loadGateRef.current;
    const sequence = gate.next();
    // A new descriptor supersedes any source read (and its late reply) for an older state.
    sourceGateRef.current.invalidate();
    setSourceLoading(false);
    // A full load supersedes any comment refresh already in flight.
    ++commentsRequestSeqRef.current;
    setError(null);
    if (!options.live && !options.saved) setSaveState('idle');
    try {
      // One round trip is enough to paint: metadata plus, for HTML/React, the exact-version
      // render document. Comments, history, grants, and refresh state are fetched separately
      // below and must never delay the executable preview.
      const descriptor = await api.viewerDescriptor(
        targetSlug,
        targetVersion === undefined ? undefined : targetVersion,
      );
      if (!gate.isCurrent(sequence) || activeSlugRef.current !== targetSlug) return;
      let view = descriptor.artifact;
      const resolvedVersion = view.version?.version;
      if (options.saved && resolvedVersion !== options.saved.version) {
        setConflict('Could not confirm the saved version. Your draft is still based on the previous version.');
        return;
      }
      let exactDoc =
        descriptor.render_doc &&
        isSandboxViewer(view.version?.type) &&
        renderDocMatches(descriptor.render_doc, view.slug, resolvedVersion)
          ? descriptor.render_doc
          : null;

      // Executable descriptors omit source. If the raw/edit surface is open, fetch the exact
      // version's source before replacing state, so an open pane is never seeded with the
      // metadata's empty body. A failed or mismatched read only closes an untouched pane; a
      // dirty draft keeps its text and current frame until the user resolves the conflict.
      const sourceActive = editingRef.current || rawOpenRef.current;
      // Judge a failed (or mismatched) source read against the draft as it stands when the reply
      // lands: the user may have typed while the live GET was still in flight.
      const hasDirtySource = (): boolean =>
        (editingRef.current || rawOpenRef.current) &&
        draftRef.current !== versionRef.current?.content;
      if (options.saved && view.version && isSandboxViewer(view.version.type)) {
        // HTML/React saves commit the submitted source. A metadata-only descriptor must
        // not replace it with null or make a second read a prerequisite for saving again.
        view = { ...view, version: { ...view.version, content: options.saved.content } };
      } else if (
        sourceActive &&
        view.version &&
        isSandboxViewer(view.version.type) &&
        view.version.content === null
      ) {
        try {
          const sourceView = await api.getArtifact(targetSlug, { version: view.version.version });
          if (!gate.isCurrent(sequence) || activeSlugRef.current !== targetSlug) return;
          if (
            sourceView.version?.version === view.version.version &&
            sourceView.version.content !== null
          ) {
            view = { ...view, version: sourceView.version };
            exactDoc =
              descriptor.render_doc &&
              renderDocMatches(descriptor.render_doc, view.slug, sourceView.version.version)
                ? descriptor.render_doc
                : null;
          } else if (!hasDirtySource()) {
            // A bundle or a mismatched reply cannot seed the raw editor; close only an untouched
            // pane rather than showing an empty source over a different version.
            closeSourceSurface();
          }
        } catch {
          if (!gate.isCurrent(sequence) || activeSlugRef.current !== targetSlug) return;
          if (!hasDirtySource()) closeSourceSurface();
        }
      }

      // Boards autosave in place: a *live* reload must never replace one while it has local
      // work in flight. Explicit navigation (history → latest) still applies normally.
      if (
        options.live &&
        view.version?.type === 'application/vnd.curio.board+json' &&
        (boardDirtyRef.current || boardInFlightRef.current || isHistoricalVersionRef.current)
      ) {
        return;
      }

      // An open source surface with a local edit keeps its draft. A draft that already matches
      // the incoming descriptor (save/reload) or an untouched pane is rehydrated losslessly.
      const currentVersion = versionRef.current;
      const preserveDraft = draftConflictsWithDescriptor({
        active: editingRef.current || rawOpenRef.current,
        draft: draftRef.current,
        currentSource: currentVersion?.content,
        descriptorSource: view.version?.content,
      });
      if (!options.saved && preserveDraft) {
        setArtifact((current) => (current ? { ...view, version: current.version } : view));
        if (view.version && currentVersion && view.version.version !== currentVersion.version) {
          setLiveVersion(view.current_version);
        }
        if (!view.public) void refreshCommentsOnly(targetSlug);
        return;
      }

      boardVersionRef.current = resolvedVersion ?? 1;
      if (exactDoc && resolvedVersion !== undefined) {
        // Seed the short-lived cache so opening Inspect or Checks immediately never has to
        // mint another document for the same exact version.
        primeRenderDoc(view.slug, resolvedVersion, exactDoc);
      }
      setArtifact(view);
      setVersion(view.version);
      setViewerDoc(exactDoc);
      setViewerFiles(
        view.version?.files ? Object.keys(view.version.files) : (descriptor.file_manifest ?? []),
      );
      // Advance the baseline after our PUT even when the user continued typing. Never
      // overwrite edits made while either the PUT or its exact descriptor was in flight.
      const continuedEditing = options.saved && draftRef.current !== options.saved.content;
      if (!continuedEditing) {
        setDraft(view.version?.content ?? '');
        draftRef.current = view.version?.content ?? '';
        if (options.saved) setEditingState(false);
      }
      if (options.saved) {
        const savedVersion = options.saved.version;
        setLiveVersion((pending) => {
          const newest = Math.max(view.current_version, pending ?? 0);
          return newest > savedVersion ? newest : null;
        });
      }
      setTagDraft((view.tags ?? []).join(', '));
      if (view.public) setComments([]);
      else void refreshCommentsOnly(targetSlug);
      // Fire secondary metadata requests in parallel instead of chaining them serially.
      void loadProposalCount();
      void loadVersionList(targetSlug, view).then((versionList) => {
        if (activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) setVersions(versionList);
      });
      // Schedule details (connector, target, errors) are for people with a role on the artifact;
      // anonymous public-link viewers (role null) never fetch or render them (AC-8).
      if (view.role !== null) {
        void api
          .refreshSchedule(targetSlug)
          .then((result) => {
            if (activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) {
              setRefreshSchedule((current) => reconcileRefreshSchedule(result.schedule, current));
            }
          })
          .catch(() => {
            if (activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) setRefreshSchedule(null);
          });
      } else {
        setRefreshSchedule(null);
      }
      if (view.role !== null) {
        void api
          .folders()
          .catch(() => ({ folders: [] as FolderView[] }))
          .then((owned) => {
            if (activeSlugRef.current === targetSlug && gate.isCurrent(sequence)) {
              setFolders(owned.folders.filter((folder) => folder.role === 'owner'));
            }
          });
      }
    } catch (err) {
      if (!gate.isCurrent(sequence) || activeSlugRef.current !== targetSlug) return;
      if (err instanceof ApiError) setError({ status: err.status, message: err.message });
      else setError({ status: 500, message: 'Could not load this artifact.' });
    }
  }, [slug, requestedVersion, loadProposalCount, refreshCommentsOnly]);

  const prevSlugRef = useRef<string>(slug);
  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    navigationSeqRef.current += 1;
    setArtifact(null);
    setVersion(null);
    setViewerDoc(null);
    setViewerFiles([]);
    setVersions([]);
    setComments([]);
    setLinkedThread([]);
    handledTargetRef.current = null;
    // Any thread read still in flight for the previous artifact is dropped when it lands.
    reviewTargetSeqRef.current += 1;
    setFocusCommentId(null);
    setProposalTargetId(null);
    // Justified navigation: drop every in-flight viewer/source read and any signed document
    // cached for the previous mount.
    invalidateViewerReads();
    clearRenderDocPrefetch();
    setUnsavedDialogOpen(false);
    setRevoked(false);
    setConflict(null);
    setLiveVersion(null);
    setPendingRequests([]);
    setPendingOpen(false);
    setPendingAnchor(null);
    setPendingTargetFile('');
    setPendingInstruction('');
    setProposalCount(0);
    setCanPropose(false);
    setProposalsOpen(false);
    setActivityOpen(false);
    setRefreshSchedule(null);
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
    versionRef.current = null;
  }, [slug, invalidateViewerReads]);

  useEffect(() => {
    // Navigating to another version closes source surfaces and rehydrates the exact source for
    // the version that is about to load. Responses from the old version are already invalid.
    navigationSeqRef.current += 1;
    invalidateViewerReads();
    setUnsavedDialogOpen(false);
    setConflict(null);
    setLiveVersion(null);
  }, [requestedVersion, invalidateViewerReads]);

  // A remounting viewer must not inherit a render URL minted for the previous mount.
  useEffect(() => {
    return () => {
      clearRenderDocPrefetch();
      loadGateRef.current.invalidate();
      sourceGateRef.current.invalidate();
    };
  }, []);

  /** Losing access ends every outstanding read and closes any source surface immediately. */
  useEffect(() => {
    if (!revoked) return;
    invalidateViewerReads();
  }, [revoked, invalidateViewerReads]);

  useEffect(() => {
    void load();
  }, [load]);

  const flushBoardKeepalive = useCallback((targetSlug: string, content: string, parentVersion: number) => {
    if (!targetSlug) return;
    void fetch(`/api/v1/artifacts/${encodeURIComponent(targetSlug)}`, {
      method: 'PUT',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content,
        parent_version: parentVersion,
        change_note: 'Board update',
      }),
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const capturedSlug = slug;
    const onPageHide = (): void => {
      if (boardSaveTimerRef.current !== null) {
        window.clearTimeout(boardSaveTimerRef.current);
        boardSaveTimerRef.current = null;
      }
      const pending = boardPendingContentRef.current;
      if (pending !== null) {
        boardPendingContentRef.current = null;
        boardDirtyRef.current = false;
        flushBoardKeepalive(capturedSlug, pending, boardVersionRef.current);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      if (boardSaveTimerRef.current !== null) {
        window.clearTimeout(boardSaveTimerRef.current);
        boardSaveTimerRef.current = null;
      }
      const pending = boardPendingContentRef.current;
      boardPendingContentRef.current = null;
      boardDirtyRef.current = false;
      boardInFlightRef.current = false;
      if (pending !== null) {
        flushBoardKeepalive(capturedSlug, pending, boardVersionRef.current);
      }
    };
  }, [slug, flushBoardKeepalive]);

  /* UI-UX U5: Focus mode toggles a class on <html>; CSS hides the app chrome and
     lets the artifact canvas fill the viewport. Esc restores everything. */
  useEffect(() => {
    document.documentElement.classList.toggle('curio-focus', focusMode);
    return () => document.documentElement.classList.remove('curio-focus');
  }, [focusMode]);

  const exitFocusMode = useCallback((): void => {
    setFocusMode(false);
    window.requestAnimationFrame(() => {
      const target =
        document.querySelector<HTMLElement>('[data-artifact-toolbar] button, [data-artifact-toolbar] a') ??
        document.querySelector<HTMLElement>('#main-canvas');
      target?.focus();
    });
  }, []);

  /* Unsaved-edit guard: non-collab edits (CSV grid, raw source) only persist as a new
     immutable version on Save, so every exit path — Done, the `e` shortcut, the Command
     Palette, and closing the tab — must offer to save or discard instead of dropping the draft. */
  const hasUnsavedChanges = hasLocalDraft({ rawOpen, editing, isCollab, version, draft });
  const performExitEditMode = useCallback((): void => {
    setUnsavedDialogOpen(false);
    setConflict(null);
    setLiveVersion(null);
    closeSourceSurface();
    void load();
  }, [load, closeSourceSurface]);
  const exitEditMode = useCallback((): void => {
    if (hasUnsavedChanges) {
      setUnsavedDialogOpen(true);
      return;
    }
    performExitEditMode();
  }, [hasUnsavedChanges, performExitEditMode]);
  const toggleRawSource = useCallback((): void => {
    if (rawOpen) {
      if (hasUnsavedChanges && !editing) {
        setUnsavedDialogOpen(true);
        return;
      }
      setRawOpen(false);
      return;
    }
    void ensureViewerSource().then((ready) => {
      if (ready) setRawOpen(true);
    });
  }, [ensureViewerSource, rawOpen, hasUnsavedChanges, editing]);
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedChanges]);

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

  const canSubscribeEvents = Boolean(me?.authenticated || artifact?.public);

  // Live updates (RD-7): refresh when another writer publishes.
  useEffect(() => {
    if (!slug || !canSubscribeEvents) return;
    const source = new EventSource(`/api/artifacts/${encodeURIComponent(slug)}/events`);
    eventSourceRef.current = source;
    source.addEventListener('version_updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          version: number;
          author_via?: string;
        };
        if (isBoardRef.current && data.version <= boardVersionRef.current) {
          if (data.author_via === 'agent') {
            void refreshCommentsOnly(slug);
          }
          return;
        }
        setLiveVersion(data.version);
        // UI-UX U5: polite screen-reader announcement for live version arrivals.
        announce(`Updated to version ${data.version}`);
      } catch {
        /* ignore malformed frames */
      }
    });
    // M28: push storage updates into the live sandbox without reloading the iframe.
    source.addEventListener('storage_updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          namespace?: string;
          key?: string;
          updated_at?: number;
        };
        if (typeof data.key === 'string' && data.key.length > 0) {
          window.dispatchEvent(
            new CustomEvent('curio:storage-updated', {
              detail: {
                slug,
                key: data.key,
                updated_at: typeof data.updated_at === 'number' ? data.updated_at : Date.now(),
              },
            }),
          );
        }
      } catch {
        /* ignore malformed frames */
      }
    });
    source.addEventListener('refresh_status', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as RefreshStatusEvent;
        // M28: the frame describes the latest attempt only; the remembered last success is kept
        // across failures so the viewer can always say how old the good data is.
        setRefreshSchedule((current) => applyRefreshStatusEvent(current, data));
        setRefreshNowTick(Date.now());
      } catch {
        /* ignore malformed frames */
      }
    });
    // M24: a new or resolved proposal refreshes the toolbar badge without a reload.
    source.addEventListener('proposal_created', () => {
      void loadProposalCount();
    });
    source.addEventListener('proposal_resolved', () => {
      void loadProposalCount();
    });
    // Reactions (👀/✅/❌ from agents, or anyone else) arrive as comment_activity; without this
    // listener they only showed up after a manual reload.
    source.addEventListener('comment_activity', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as { comment_id?: unknown };
        if (typeof data.comment_id !== 'string') return;
        void refreshCommentsOnly(slug);
      } catch {
        /* ignore malformed frames */
      }
    });
    source.addEventListener('agent_progress', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          comment_id?: string;
          handle?: string;
          phase?: AgentProgressPhase;
          detail?: string | null;
          ts?: number;
        };
        if (
          typeof data.comment_id !== 'string' ||
          typeof data.handle !== 'string' ||
          typeof data.phase !== 'string'
        ) {
          return;
        }
        const key = `${data.comment_id}:${data.handle}`;
        const existingTimer = agentProgressTimersRef.current.get(key);
        if (existingTimer) {
          clearTimeout(existingTimer);
          agentProgressTimersRef.current.delete(key);
        }
        if (data.phase === 'done' || data.phase === 'cancelled' || data.phase === 'error') {
          // The live feed is over; the persisted run summary takes over on the next comment refresh.
          setAgentProgress((current) => {
            if (!(key in current)) return current;
            const next = { ...current };
            delete next[key];
            return next;
          });
          void refreshCommentsOnly(slug);
          return;
        }
        const detail = typeof data.detail === 'string' ? data.detail.trim() : '';
        const frameTs = typeof data.ts === 'number' ? data.ts : Date.now();
        setAgentProgress((current) => {
          // The daemon opens every run with `thinking` / "starting"; later `thinking` frames are
          // per-turn notices. A new run starts from scratch so a restarted run (no terminal frame
          // for the previous attempt inside the 120s window) inherits neither its steps nor its
          // start time.
          const continuesRun = current[key] !== undefined && !(data.phase === 'thinking' && detail === 'starting');
          const previous = continuesRun ? current[key] : undefined;
          // Only tool calls (`working` frames with a detail) become steps; phase notices like
          // "starting" stay in the header line. Repeated identical steps are collapsed.
          const steps = previous ? [...previous.steps] : [];
          // The feed keeps the newest AGENT_STEP_FEED_MAX lines, but the counter shows every step
          // the run accepted, so it keeps rising after the visible list stops growing.
          let step_count = previous?.step_count ?? steps.length;
          if (data.phase === 'working' && detail && steps[steps.length - 1] !== detail) {
            steps.push(detail);
            step_count += 1;
            if (steps.length > AGENT_STEP_FEED_MAX) steps.splice(0, steps.length - AGENT_STEP_FEED_MAX);
          }
          const entry: AgentRunLiveView = {
            comment_id: data.comment_id as string,
            handle: data.handle as string,
            phase: data.phase as AgentProgressPhase,
            steps,
            step_count,
            started_at: previous?.started_at ?? frameTs,
            // Frames can arrive out of order; the run clock must never rewind (it would restart
            // the elapsed anchor and misreport how long the run has been going).
            ts: Math.max(previous?.ts ?? frameTs, frameTs),
          };
          return { ...current, [key]: entry };
        });
        const timer = setTimeout(() => {
          agentProgressTimersRef.current.delete(key);
          setAgentProgress((current) => {
            if (!(key in current)) return current;
            const next = { ...current };
            delete next[key];
            return next;
          });
        }, 120_000);
        agentProgressTimersRef.current.set(key, timer);
      } catch {
        /* ignore malformed frames */
      }
    });
    source.addEventListener('access_revoked', () => {
      source.close();
      invalidateViewerReads();
      setError({ status: 403, message: 'Your access to this artifact was revoked.' });
    });
    source.addEventListener('artifact_deleted', () => {
      source.close();
      invalidateViewerReads();
      setError({ status: 404, message: 'This artifact was deleted.' });
    });
    return () => {
      source.close();
      eventSourceRef.current = null;
      for (const timer of agentProgressTimersRef.current.values()) clearTimeout(timer);
      agentProgressTimersRef.current.clear();
      setAgentProgress({});
    };
  }, [slug, canSubscribeEvents, loadProposalCount, announce, refreshCommentsOnly, invalidateViewerReads]);

  const reloadToLatest = useCallback(async (): Promise<void> => {
    const targetSlug = slug;
    if (!targetSlug) return;
    setLiveVersion(null);
    // A board with unsaved local edits must not be replaced underneath the editor.
    if (isBoardRef.current && (boardDirtyRef.current || boardInFlightRef.current || isHistoricalVersionRef.current)) {
      return;
    }
    // Reuse the lightweight viewer path so an HTML/React live update does not pull authored
    // source unless a source surface is open; comments arrive independently after the frame.
    await load({ live: true });
  }, [slug, load]);

  const flushBoardQueue = useCallback(
    (targetSlug: string): void => {
      if (boardSaveTimerRef.current !== null) {
        window.clearTimeout(boardSaveTimerRef.current);
        boardSaveTimerRef.current = null;
      }
      if (activeSlugRef.current !== targetSlug) return;
      if (boardInFlightRef.current) return;
      const nextContent = boardPendingContentRef.current;
      if (nextContent === null) {
        boardDirtyRef.current = false;
        return;
      }
      boardPendingContentRef.current = null;
      boardInFlightRef.current = true;
      const baseVersion = boardVersionRef.current;
      setSaveState('saving');
      void api
        .updateArtifact(targetSlug, {
          content: nextContent,
          parent_version: baseVersion,
          change_note: 'Board update',
        })
        .then((res) => {
          if (activeSlugRef.current !== targetSlug) return;
          boardInFlightRef.current = false;
          if (res.version) {
            boardVersionRef.current = res.version;
            setArtifact((cur) => (cur && cur.slug === targetSlug ? { ...cur, current_version: res.version } : cur));
            setVersion((cur) => (cur ? { ...cur, version: res.version, content: nextContent } : cur));
            setLiveVersion((cur) => (cur !== null && cur <= res.version ? null : cur));
            setVersions((prev) => {
              if (prev.some((entry) => entry.version === res.version)) return prev;
              const base = prev[0];
              if (!base) return prev;
              return [
                {
                  ...base,
                  version: res.version,
                  change_note: 'Board update',
                  created_at: Date.now(),
                },
                ...prev,
              ];
            });
          }
          if (boardPendingContentRef.current !== null) {
            flushBoardQueue(targetSlug);
          } else {
            boardDirtyRef.current = false;
            setSaveState('saved');
            if (res.version && res.version > baseVersion + 1) {
              // Server 3-way merged concurrent edits; pull the merged snapshot once the queue is idle.
              void reloadToLatest();
            } else {
              void api
                .versions(targetSlug)
                .then((list) => {
                  if (activeSlugRef.current === targetSlug) {
                    setVersions(list.versions);
                  }
                })
                .catch(() => {});
            }
          }
        })
        .catch((err: unknown) => {
          if (activeSlugRef.current !== targetSlug) return;
          boardInFlightRef.current = false;
          if (err instanceof ApiError && err.status === 409) {
            boardPendingContentRef.current = null;
            boardDirtyRef.current = false;
            setSaveState('idle');
            toast({ title: 'Board updated elsewhere — reloaded latest version.', tone: 'warning' });
            void reloadToLatest();
          } else {
            toast({
              title: err instanceof ApiError ? err.message : 'Could not save board change.',
              tone: 'danger',
            });
            if (boardPendingContentRef.current !== null) {
              flushBoardQueue(targetSlug);
            } else {
              boardDirtyRef.current = false;
              setSaveState('idle');
            }
          }
        });
    },
    [toast, reloadToLatest],
  );

  const saveBoardInstant = useCallback(
    (nextContent: string): void => {
      if (!canEdit || !artifact || isHistoricalVersion) return;
      const targetSlug = artifact.slug;
      setDraft(nextContent);
      boardPendingContentRef.current = nextContent;
      boardDirtyRef.current = true;
      setSaveState('saving');
      if (boardInFlightRef.current) {
        return;
      }
      if (boardSaveTimerRef.current !== null) window.clearTimeout(boardSaveTimerRef.current);
      boardSaveTimerRef.current = window.setTimeout(() => {
        boardSaveTimerRef.current = null;
        flushBoardQueue(targetSlug);
      }, 250);
    },
    [canEdit, artifact, isHistoricalVersion, flushBoardQueue],
  );

  // Live updates refresh the viewer automatically as long as nobody is mid-edit (RD-7).
  useEffect(() => {
    if (liveVersion === null || editing || hasUnsavedChanges || saveState === 'saving') return;
    if (isHistoricalVersion) return;
    if (isBoard && (boardDirtyRef.current || boardInFlightRef.current)) return;
    void reloadToLatest();
  }, [liveVersion, editing, hasUnsavedChanges, saveState, isHistoricalVersion, isBoard, reloadToLatest]);

  /** Save the live room content as a named immutable version (VS-5). */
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

  const saveNamedVersion = async (): Promise<void> => {
    setSnapshotState('saving');
    try {
      const result = await api.snapshot(slug);
      toast({ title: result.message, tone: 'success' });
      announce(result.message);
      await load();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Could not save a version.';
      toast({ title: message, tone: 'danger' });
    } finally {
      setSnapshotState('idle');
    }
  };

  const save = async (): Promise<void> => {
    if (!artifact || !version) return;
    const targetSlug = artifact.slug;
    const targetVersion = version.version;
    const navigation = navigationSeqRef.current;
    setSaveState('saving');
    setConflict(null);
    try {
      const result = await api.updateArtifact(targetSlug, {
        content: draft,
        parent_version: targetVersion,
        change_note: `Edited in the browser by ${me?.user?.email ?? 'a teammate'}`,
      });
      // The user navigated while the write was in flight: leave the new view alone. The
      // descriptor that loaded it stays authoritative; never relabel it with this save.
      if (navigationSeqRef.current !== navigation || activeSlugRef.current !== targetSlug) {
        if (activeSlugRef.current === targetSlug) setSaveState('idle');
        return;
      }
      const unchanged = result.no_op === true && result.version === targetVersion;
      if (!Number.isInteger(result.version) || (!unchanged && result.version !== targetVersion + 1)) {
        setSaveState('idle');
        setConflict('No new version was confirmed. Your draft has been preserved.');
        return;
      }
      await load({ saved: { version: result.version, content: draft } });
      if (navigationSeqRef.current === navigation && activeSlugRef.current === targetSlug) {
        setSaveState('saved');
      }
    } catch (err) {
      setSaveState('idle');
      if (err instanceof ApiError && err.status === 409) {
        const payload = err.payload as { current_version?: number; diff?: string };
        setConflict(
          `Someone published version ${payload.current_version ?? 'unknown'} while you were editing. Copy the diff below and rebase your change (or continue editing after reloading).\n\n${payload.diff ?? ''}`,
        );
      } else if (err instanceof ApiError) {
        setConflict(err.message);
      } else {
        setConflict('Save failed.');
      }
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
    if (artifact.owned) {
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
  }, [artifact, version, commentsOpen, sideRail, canEdit, editing, focusMode, exitFocusMode, exitEditMode, setEditing, pdfPreset]);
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
      canShare={artifact.owned}
      view={browserChecks.view}
      viewError={browserChecks.error}
      onReloadView={browserChecks.reload}
      onShare={() => setShareOpen(true)}
      onClose={() => setChecksOpen(false)}
    />
  ) : null;

  /** Claude Artifacts-style slim 48px full-mode top bar (portaled into Layout's header). */
  const topBarContent = (
    <div className="flex w-full min-w-0 items-center gap-1 text-sm sm:gap-2" data-print-hide data-artifact-toolbar>
      {/* Left: Home button + Title actions dropdown (matching Claude Artifacts full view). */}
      <Link
        to="/"
        aria-label="Back to gallery"
        title={folderName ? `Back to Gallery (${folderName})` : 'Back to Gallery'}
        data-touch-target
        className="grid min-h-[44px] min-w-[44px] shrink-0 place-items-center border border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0"
      >
        <Home className="h-4 w-4" aria-hidden="true" />
      </Link>

      <DropdownMenu.Root open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
        <div className="flex h-8 min-w-0 flex-1 items-center border border-transparent hover:border-[var(--color-line)] hover:bg-[var(--color-surface-hover)] sm:flex-initial sm:max-w-md">
          <h1
            className="flex min-w-0 cursor-pointer items-center gap-1.5 px-2 font-mono text-sm font-normal text-[var(--color-ink)]"
            onClick={() => setActionsMenuOpen((open) => !open)}
          >
            {artifact.icon ? <span aria-hidden="true" className="shrink-0">{artifact.icon}</span> : null}
            <span className="truncate">{artifact.title}</span>
          </h1>
          <DropdownMenu.Trigger
            className="grid h-8 w-7 shrink-0 place-items-center text-[var(--color-muted)] hover:text-[var(--color-ink)]"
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
              {artifact.owned ? (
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
      <div className="hidden items-center gap-1.5 md:flex">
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

      {/* Right cluster: Edit, Activity, Proposals, Edit Requests, Comments, Share */}
      <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
        {canEdit && isInlineEditable ? (
          editing ? (
            <button
              type="button"
              onClick={exitEditMode}
              aria-label="Done"
              data-testid="exit-edit-mode"
              data-touch-target
              className="inline-flex min-h-[44px] items-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-surface-hover)] px-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-weak)] sm:h-8 sm:min-h-0 sm:px-2.5"
            >
              <span>Done</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              disabled={sourceLoading}
              aria-label="Edit"
              title="Edit artifact (e)"
              data-testid="enter-edit-mode"
              data-touch-target
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] sm:h-8 sm:min-h-0 sm:min-w-0 sm:px-2.5"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Edit</span>
            </button>
          )
        ) : null}

        <button
          type="button"
          onClick={() => setActivityOpen(true)}
          aria-pressed={activityOpen}
          aria-label="Activity"
          title="Activity timeline"
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border border-[var(--color-line)] px-2 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] sm:h-8 sm:min-h-0 sm:min-w-[32px]"
          data-testid="activity-button"
          data-touch-target
        >
          <Activity className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden xl:inline">Activity</span>
        </button>

        <button
          type="button"
          onClick={() => setProposalsOpen(true)}
          disabled={artifact.public}
          aria-pressed={proposalsOpen}
          aria-label={proposalCount > 0 ? `Proposals (${proposalCount})` : 'Proposals'}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border border-[var(--color-line)] px-2 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] disabled:opacity-50 sm:h-8 sm:min-h-0 sm:min-w-0"
          data-testid="proposals-button"
          data-touch-target
        >
          <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Proposals</span>
          {proposalCount > 0 ? <span className="font-mono">({proposalCount})</span> : null}
        </button>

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

        <button
          type="button"
          onClick={() => (pendingOpen ? setPendingOpen(false) : openPendingComposer())}
          aria-pressed={pendingOpen}
          disabled={artifact.public || !canComment}
          title="Edit requests"
          className="hidden h-8 items-center gap-1.5 border border-[var(--color-line)] px-2 text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] disabled:opacity-50 sm:inline-flex"
          data-testid="request-edit"
          data-touch-target
        >
          <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden xl:inline">Edit requests</span>
          {pendingRequests.length > 0 ? <span className="font-mono">({pendingRequests.length})</span> : null}
        </button>

        <button
          type="button"
          onClick={() =>
            commentsOpen ? sideRail?.close() : sideRail?.open('Comments', 'artifact:comments')
          }
          aria-pressed={commentsOpen}
          aria-label={openCommentsCount > 0 ? `Comments (${openCommentsCount})` : 'Comments'}
          disabled={artifact.public}
          data-touch-target
          className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border px-2 text-xs disabled:opacity-50 sm:h-8 sm:min-h-0 sm:min-w-0 sm:px-2.5 ${
            commentsOpen
              ? 'border-[var(--color-ink)] bg-[var(--color-surface-hover)] text-[var(--color-ink)]'
              : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Comments</span>
          {openCommentsCount > 0 ? <span className="font-mono">({openCommentsCount})</span> : null}
        </button>

        {checksAvailable ? (
          <button
            type="button"
            onClick={() => setChecksOpen((open) => !open)}
            aria-pressed={checksOpen}
            aria-label={browserChecks.view?.status ? `Checks (${checkStatusLabel(browserChecks.view.status)})` : 'Browser checks'}
            title="Browser checks: desktop and mobile previews"
            data-testid="checks-button"
            data-touch-target
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border px-2 text-xs disabled:opacity-50 sm:h-8 sm:min-h-0 sm:min-w-0 sm:px-2.5"
          >
            <MonitorCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Checks</span>
            {browserChecks.view?.status ? (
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
            ) : null}
          </button>
        ) : null}

        {artifact.owned ? (
          <button
            type="button"
            aria-label="Share"
            onClick={() => setShareOpen(true)}
            data-touch-target
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] sm:h-8 sm:min-h-0 sm:min-w-0 sm:px-3"
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Share</span>
          </button>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-[calc(100dvh-3rem)] flex-col">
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
              <div ref={viewerRef} data-artifact-canvas>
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
        <div ref={viewerRef} data-artifact-canvas className="flex-1">
          {checksPanel ?? (
            <ViewerSwitch
              artifact={artifact}
              version={version}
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

      {shareOpen ? (
        <Suspense fallback={null}>
          <ShareDialog slug={artifact.slug} onClose={() => setShareOpen(false)} />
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
