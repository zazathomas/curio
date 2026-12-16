import { Component, lazy, Suspense, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, type MeResponse } from './lib/api';
import { Layout, type Branding } from './components/Layout';
import { ToastProvider } from './components/ToastProvider';
import { LiveAnnouncer } from './components/LiveAnnouncer';
import { CommandPaletteProvider } from './components/CommandPalette';
import { ShortcutsModal } from './components/ShortcutsModal';
import { ErrorPage } from './components/ErrorPage';
import { SkeletonPage } from './components/Skeleton';
import { GalleryPage } from './pages/GalleryPage';

// The gallery is the landing route and stays in the entry chunk so its own loading
// skeletons render synchronously on first paint; every other route is lazy and the
// Suspense skeleton below covers the (brief) chunk fetch.
const loadSignInPage = () => import('./pages/SignInPage').then((m) => ({ default: m.SignInPage }));
const loadArtifactPage = () => import('./pages/ArtifactPage').then((m) => ({ default: m.ArtifactPage }));
const loadHistoryPage = () => import('./pages/HistoryPage').then((m) => ({ default: m.HistoryPage }));
const loadSettingsPage = () => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }));
const loadAdminPage = () => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }));
const loadConfirmActionPage = () => import('./pages/ConfirmActionPage').then((m) => ({ default: m.ConfirmActionPage }));

const loadReviewInboxPage = () =>
  import('./pages/ReviewInboxPage').then((m) => ({ default: m.ReviewInboxPage }));

const SignInPage = lazy(loadSignInPage);
const ArtifactPage = lazy(loadArtifactPage);
const HistoryPage = lazy(loadHistoryPage);
const SettingsPage = lazy(loadSettingsPage);
const AdminPage = lazy(loadAdminPage);
const ConfirmActionPage = lazy(loadConfirmActionPage);
const ReviewInboxPage = lazy(loadReviewInboxPage);

function once(preload: () => unknown): () => void {
  let started = false;
  return () => {
    if (started) return;
    started = true;
    void preload();
  };
}

let artifactPreloaded = false;
/** Warm the ArtifactPage chunk on hover/focus from gallery links so navigation feels instant. */
export function preloadArtifactPage(): void {
  if (artifactPreloaded) return;
  artifactPreloaded = true;
  void loadArtifactPage();
}

/** Per-route chunk preloaders for hover/focus warming from the shell navigation. */
export const preloadHistoryPage = once(loadHistoryPage);
export const preloadSettingsPage = once(loadSettingsPage);
export const preloadAdminPage = once(loadAdminPage);
export const preloadConfirmActionPage = once(loadConfirmActionPage);
export const preloadSignInPage = once(loadSignInPage);
export const preloadReviewInboxPage = once(loadReviewInboxPage);

const ROUTE_PRELOADERS: readonly [RegExp, () => unknown][] = [
  [/^\/a\/[^/]+\/history\/?$/, preloadHistoryPage],
  [/^\/a\/[^/]+/, preloadArtifactPage],
  [/^\/settings(?:\/|$)/, preloadSettingsPage],
  [/^\/admin(?:\/|$)/, preloadAdminPage],
  [/^\/(?:inbox|confirmations)(?:\/|$)/, preloadReviewInboxPage],
  [/^\/confirm\//, preloadConfirmActionPage],
  [/^\/auth\//, preloadSignInPage],
];

/** Kick off the matched lazy route chunk immediately alongside `api.me()` to eliminate waterfalling. */
export function preloadRouteChunk(pathname: string): void {
  for (const [pattern, preload] of ROUTE_PRELOADERS) {
    if (pattern.test(pathname)) {
      preload();
      return;
    }
  }
}

if (typeof window !== 'undefined') preloadRouteChunk(window.location.pathname);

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
      const session = await api.me();
      if (seq !== refreshSeqRef.current) return;
      setMe(session);
    } catch {
      if (seq !== refreshSeqRef.current) return;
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
