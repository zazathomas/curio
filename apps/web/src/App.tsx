import { Component, lazy, Suspense, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom';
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
const SignInPage = lazy(() => import('./pages/SignInPage').then((m) => ({ default: m.SignInPage })));
const ArtifactPage = lazy(() => import('./pages/ArtifactPage').then((m) => ({ default: m.ArtifactPage })));
const HistoryPage = lazy(() => import('./pages/HistoryPage').then((m) => ({ default: m.HistoryPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })));
const ConfirmActionPage = lazy(() =>
  import('./pages/ConfirmActionPage').then((m) => ({ default: m.ConfirmActionPage })),
);
const ReviewInboxPage = lazy(() =>
  import('./pages/ReviewInboxPage').then((m) => ({ default: m.ReviewInboxPage })),
);

function ArtifactRoute({ me }: { me: MeResponse | null }) {
  const { slug = '' } = useParams<{ slug: string }>();
  return <ArtifactPage key={slug} me={me} />;
}

export interface SessionState {
  me: MeResponse | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

class AppErrorBoundary extends Component<
  { authenticated: boolean; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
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

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [branding, setBranding] = useState<Branding | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  const refresh = useCallback(async () => {
    try {
      // UI-UX U2: branding is public metadata fetched once with the session bootstrap.
      const [session, authConfig] = await Promise.all([
        api.me(),
        api.authConfig().catch(() => null),
      ]);
      setMe(session);
      if (authConfig?.branding) setBranding(authConfig.branding);
    } catch {
      setMe({ authenticated: false, auth_mode: 'magic_link' });
    } finally {
      setLoading(false);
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
              <AppErrorBoundary authenticated={Boolean(me?.authenticated)}>
                <Suspense fallback={<SkeletonPage />}>
                  <Routes>
                    <Route path="/" element={<GalleryPage me={me} />} />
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
              </AppErrorBoundary>
            </Layout>
          )}
          <ShortcutsModal />
        </CommandPaletteProvider>
      </ToastProvider>
    </LiveAnnouncer>
  );
}

export { Navigate };
