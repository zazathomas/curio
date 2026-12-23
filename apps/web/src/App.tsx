import { Component, Suspense, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  api,
  clearInitialGalleryPrefetch,
  clearViewerDescriptorPrefetch,
  consumeBootMe,
  prefetchBootSession,
  prefetchInitialGallery,
  prefetchViewerDescriptor,
  setAuthedBootHint,
  type MeResponse,
} from './lib/api';
import { lazyWithPreload } from './lib/lazyWithPreload';
import { setThumbnailOwner } from './lib/thumbnailPictures';
import { Layout, type Branding } from './components/Layout';
import { ToastProvider } from './components/ToastProvider';
import { LiveAnnouncer } from './components/LiveAnnouncer';
import { CommandPaletteProvider } from './components/CommandPalette';
import { ShortcutsModal } from './components/ShortcutsModal';
import { ErrorPage } from './components/ErrorPage';
import { SkeletonPage } from './components/Skeleton';
import { GalleryPage } from './pages/GalleryPage';

// The gallery is the landing route and stays in the entry chunk so its own loading
// skeletons render synchronously on first paint; every other route is lazy and renders
// synchronously once preloaded (zero Suspense fallback flash / 300ms throttle).
const signInRoute = lazyWithPreload(() => import('./pages/SignInPage'), (m) => m.SignInPage);
const artifactRoute = lazyWithPreload(() => import('./pages/ArtifactPage'), (m) => m.ArtifactPage);
const historyRoute = lazyWithPreload(() => import('./pages/HistoryPage'), (m) => m.HistoryPage);
const settingsRoute = lazyWithPreload(() => import('./pages/SettingsPage'), (m) => m.SettingsPage);
const adminRoute = lazyWithPreload(() => import('./pages/AdminPage'), (m) => m.AdminPage);
const confirmActionRoute = lazyWithPreload(() => import('./pages/ConfirmActionPage'), (m) => m.ConfirmActionPage);
const reviewInboxRoute = lazyWithPreload(() => import('./pages/ReviewInboxPage'), (m) => m.ReviewInboxPage);

const SignInPage = signInRoute.Component;
const ArtifactPage = artifactRoute.Component;
const HistoryPage = historyRoute.Component;
const SettingsPage = settingsRoute.Component;
const AdminPage = adminRoute.Component;
const ConfirmActionPage = confirmActionRoute.Component;
const ReviewInboxPage = reviewInboxRoute.Component;

/** Warm the ArtifactPage chunk on hover/focus from gallery links so navigation renders synchronously. */
export function preloadArtifactPage(): void {
  void artifactRoute.preload();
}

/** Per-route chunk preloaders for hover/focus warming from the shell navigation. */
export const preloadHistoryPage = (): void => { void historyRoute.preload(); };
export const preloadSettingsPage = (): void => { void settingsRoute.preload(); };
export const preloadAdminPage = (): void => { void adminRoute.preload(); };
export const preloadConfirmActionPage = (): void => { void confirmActionRoute.preload(); };
export const preloadSignInPage = (): void => { void signInRoute.preload(); };
export const preloadReviewInboxPage = (): void => { void reviewInboxRoute.preload(); };

const ROUTE_PRELOADERS: readonly [RegExp, () => Promise<void>][] = [
  [/^\/a\/[^/]+\/history\/?$/, historyRoute.preload],
  [/^\/a\/[^/]+/, artifactRoute.preload],
  [/^\/settings(?:\/|$)/, settingsRoute.preload],
  [/^\/admin(?:\/|$)/, adminRoute.preload],
  [/^\/(?:inbox|confirmations)(?:\/|$)/, reviewInboxRoute.preload],
  [/^\/confirm\//, confirmActionRoute.preload],
  [/^\/auth\//, signInRoute.preload],
];

/** Kick off the matched lazy route chunk immediately alongside `api.me()` to eliminate waterfalling. */
export function preloadRouteChunk(pathname: string): Promise<void> | null {
  for (const [pattern, preload] of ROUTE_PRELOADERS) {
    if (pattern.test(pathname)) {
      return preload();
    }
  }
  return null;
}

const ARTIFACT_VIEW_PATH_RE = /^\/a\/([^/]+)(?:\/v\/(\d+))?\/?$/;

let initialRouteChunkPromise: Promise<void> | null = null;

if (typeof window !== 'undefined') {
  const { pathname, search } = window.location;
  initialRouteChunkPromise = preloadRouteChunk(pathname);
  // Start session + branding + route-critical data before React mounts (no serial waterfall).
  prefetchBootSession();
  if (pathname === '/') {
    prefetchInitialGallery(search);
  } else {
    const match = ARTIFACT_VIEW_PATH_RE.exec(pathname);
    if (match && match[1]) {
      try {
        const slug = decodeURIComponent(match[1]);
        const version = match[2] ? Number(match[2]) : undefined;
        prefetchViewerDescriptor(slug, version);
      } catch {
        /* Malformed percent-encoding falls through to normal route handling. */
      }
    }
  }
}

function ArtifactRoute({ me }: { me: MeResponse | null }) {
  const { slug = '' } = useParams<{ slug: string }>();
  return <ArtifactPage key={slug} me={me} />;
}

export interface SessionState {
  me: MeResponse | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

interface AppErrorBoundaryProps {
  authenticated: boolean;
  /** `${location.pathname}${location.search}`: a new destination clears a previous crash. */
  resetKey: string;
  children: ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  resetKey: string;
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { hasError: false, resetKey: '' };

  /** Reset on navigation (pathname or query) in the same render pass, without remounting the shell. */
  static getDerivedStateFromProps(
    props: AppErrorBoundaryProps,
    state: AppErrorBoundaryState,
  ): Partial<AppErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { resetKey: props.resetKey, hasError: false };
    }
    return null;
  }

  static getDerivedStateFromError(): Partial<AppErrorBoundaryState> {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled cleanly via the fallback ErrorPage.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <ErrorPage
          status={500}
          authenticated={this.props.authenticated}
          onRetry={() => {
            this.setState({ hasError: false });
            window.location.reload();
          }}
        />
      );
    }
    return this.props.children;
  }
}

function RoutedErrorBoundary({ authenticated, children }: { authenticated: boolean; children: ReactNode }) {
  const location = useLocation();
  return (
    <AppErrorBoundary authenticated={authenticated} resetKey={`${location.pathname}${location.search}`}>
      {children}
    </AppErrorBoundary>
  );
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [baseUrl, setBaseUrl] = useState<string>();
  const [branding, setBranding] = useState<Branding | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const isInitialBoot = seq === 1;
    // UI-UX U2: branding is public metadata; fetch in parallel without blocking route render.
    void api
      .authConfig()
      .then((authConfig) => {
        if (seq !== refreshSeqRef.current) return;
        setBaseUrl(authConfig.base_url);
        // Clear branding when the server omits it so stale customization never lingers.
        setBranding(authConfig?.branding ?? undefined);
      })
      .catch(() => null);
    try {
      const sessionPromise = isInitialBoot ? consumeBootMe() : api.me();
      const chunkPromise = isInitialBoot ? initialRouteChunkPromise : null;
      if (isInitialBoot) initialRouteChunkPromise = null;
      const [session] = chunkPromise
        ? await Promise.all([sessionPromise, chunkPromise.catch(() => undefined)])
        : [await sessionPromise];
      if (seq !== refreshSeqRef.current) return;
      setAuthedBootHint(Boolean(session.authenticated));
      setThumbnailOwner(session.authenticated ? (session.user?.id ?? null) : null);
      setMe(session);
    } catch {
      if (seq !== refreshSeqRef.current) return;
      setAuthedBootHint(false);
      setMe({ authenticated: false, auth_mode: 'magic_link' });
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Apply custom workspace title & favicon (defaults to /favicon.svg Curio mark).
  useEffect(() => {
    const title = branding?.name?.trim() || 'Curio';
    document.title = title;
    const rawIcon = branding?.favicon_url?.trim() || branding?.logo_url?.trim() || '/favicon.svg';
    const safeIcon = rawIcon.startsWith('/') || /^https?:\/\//i.test(rawIcon) ? rawIcon : '/favicon.svg';
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    if (link.getAttribute('href') !== safeIcon) {
      link.setAttribute('href', safeIcon);
      if (safeIcon.endsWith('.svg')) link.type = 'image/svg+xml';
      else link.removeAttribute('type');
    }
  }, [branding?.name, branding?.favicon_url, branding?.logo_url]);

  const onSignOut = useCallback(async () => {
    setAuthedBootHint(false);
    clearInitialGalleryPrefetch();
    setThumbnailOwner(null);
    clearViewerDescriptorPrefetch();
    await api.logout().catch(() => undefined);
    await refresh();
    navigate('/auth/signin');
  }, [navigate, refresh]);

  const user = useMemo(() => {
    if (!me?.authenticated || !me.user) return null;
    return { email: me.user.email, is_operator: me.user.is_operator };
  }, [me]);

  return (
    <LiveAnnouncer>
      <ToastProvider>
        <CommandPaletteProvider>
          {loading ? (
            <div className="grid min-h-full place-items-center font-mono text-sm text-[var(--color-muted)]" role="status">
              Loading Curio…
            </div>
          ) : (
            <Layout me={user} authSource={me?.auth_source} branding={branding} onSignOut={user ? onSignOut : undefined}>
              <RoutedErrorBoundary authenticated={Boolean(me?.authenticated)}>
                <Suspense fallback={<SkeletonPage />}>
                  <Routes>
                    <Route path="/" element={<GalleryPage key={me?.user?.id} me={me} baseUrl={baseUrl} />} />
                    <Route path="/a/:slug" element={<ArtifactRoute me={me} />} />
                    <Route path="/a/:slug/v/:version" element={<ArtifactRoute me={me} />} />
                    <Route path="/a/:slug/history" element={<HistoryPage me={me} />} />
                    <Route path="/settings" element={<SettingsPage me={me} />} />
                    <Route path="/admin" element={<AdminPage me={me} />} />
                    <Route path="/inbox" element={<ReviewInboxPage me={me} />} />
                    <Route path="/confirm/:id" element={<ConfirmActionPage me={me} />} />
                    {/* The standalone confirmations list is retired: the Inbox lists the same rows. An
                        old bookmark lands there with history replacement, so Back never returns to a
                        page that no longer exists. */}
                    <Route path="/confirmations" element={<Navigate to="/inbox" replace />} />
                    <Route path="/auth/signin" element={<SignInPage me={me} onSignedIn={refresh} />} />
                    <Route path="/auth/verify" element={<SignInPage me={me} onSignedIn={refresh} />} />
                    <Route path="*" element={<ErrorPage status={404} authenticated={Boolean(me?.authenticated)} />} />
                  </Routes>
                </Suspense>
              </RoutedErrorBoundary>
            </Layout>
          )}
          <ShortcutsModal />
        </CommandPaletteProvider>
      </ToastProvider>
    </LiveAnnouncer>
  );
}

export { Navigate };
