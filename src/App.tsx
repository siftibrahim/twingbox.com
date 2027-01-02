import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Wrench } from 'lucide-react';
import { AnnouncementVideoModal } from './components/AnnouncementVideoModal';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MiniPlayer } from './components/MiniPlayer';
import { AppProvider, useApp } from './context/AppContext';
import { UploadProvider } from './context/UploadContext';
import { HomePage } from './pages/HomePage';
import { applyPageSeo } from './lib/seo';
import type { VideoRecord } from './types/media';

const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })));
const ChannelPage = lazy(() => import('./pages/ChannelPage').then((m) => ({ default: m.ChannelPage })));
const LibraryPage = lazy(() => import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage })));
const LivePage = lazy(() => import('./pages/LivePage').then((m) => ({ default: m.LivePage })));
const PlaylistsPage = lazy(() => import('./pages/PlaylistsPage').then((m) => ({ default: m.PlaylistsPage })));
const PrivacyPolicyPage = lazy(() => import('./pages/PrivacyPolicyPage').then((m) => ({ default: m.PrivacyPolicyPage })));
const SearchPage = lazy(() => import('./pages/SearchPage').then((m) => ({ default: m.SearchPage })));
const ShortsPage = lazy(() => import('./pages/ShortsPage').then((m) => ({ default: m.ShortsPage })));
const StudioPage = lazy(() => import('./pages/StudioPage').then((m) => ({ default: m.StudioPage })));
const SubscriptionsPage = lazy(() => import('./pages/SubscriptionsPage').then((m) => ({ default: m.SubscriptionsPage })));
const TermsPage = lazy(() => import('./pages/TermsPage').then((m) => ({ default: m.TermsPage })));
const UploadPage = lazy(() => import('./pages/UploadPage').then((m) => ({ default: m.UploadPage })));
const WatchPage = lazy(() => import('./pages/WatchPage').then((m) => ({ default: m.WatchPage })));

function RouteFallback({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div
      className={
        fullScreen
          ? 'min-h-screen w-full flex items-center justify-center bg-white dark:bg-[#0F0F0F]'
          : 'min-h-[50vh] w-full flex items-center justify-center bg-transparent'
      }
      aria-busy="true"
    >
      <div className="w-7 h-7 rounded-full border-2 border-neutral-300 dark:border-neutral-700 border-t-rose-600 animate-spin" />
    </div>
  );
}

function parseLocation() {
  return {
    pathname: window.location.pathname || '/',
    search: window.location.search || '',
  };
}

function TwingBoxRouter() {
  const {
    settings,
    isAdmin,
    superAdminRedirectPending,
    consumeSuperAdminRedirect,
    miniPlayer,
    openMiniPlayer,
    closeMiniPlayer,
    activeWatchRef,
    tr,
  } = useApp();
  const [loc, setLoc] = useState(parseLocation);
  const prevPathRef = useRef(loc.pathname);

  useEffect(() => {
    prevPathRef.current = loc.pathname;
  }, [loc.pathname]);

  const maybeAutoDockMiniPlayer = useCallback(
    (fromPath: string, toPath: string) => {
      if (!fromPath.startsWith('/watch/')) return;
      if (toPath.startsWith('/watch/') || toPath.startsWith('/shorts') || toPath.startsWith('/admin')) {
        activeWatchRef.current = null;
        return;
      }
      const snap = activeWatchRef.current;
      activeWatchRef.current = null;
      if (snap && snap.playing && snap.currentTime > 0.2) {
        openMiniPlayer(snap.video, snap.currentTime);
      }
    },
    [activeWatchRef, openMiniPlayer]
  );

  useEffect(() => {
    const onPop = () => {
      const next = parseLocation();
      maybeAutoDockMiniPlayer(prevPathRef.current, next.pathname);
      prevPathRef.current = next.pathname;
      setLoc(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [maybeAutoDockMiniPlayer]);

  const navigate = useCallback(
    (to: string) => {
      const url = new URL(to, window.location.origin);
      if (
        url.pathname.startsWith('/watch/') ||
        url.pathname.startsWith('/shorts') ||
        url.pathname.startsWith('/live')
      ) {
        closeMiniPlayer();
      }
      maybeAutoDockMiniPlayer(prevPathRef.current, url.pathname);
      prevPathRef.current = url.pathname;
      if (url.pathname + url.search !== window.location.pathname + window.location.search) {
        window.history.pushState({}, '', url.pathname + url.search);
      }
      setLoc({ pathname: url.pathname, search: url.search });
      window.scrollTo({ top: 0, behavior: 'auto' });
    },
    [closeMiniPlayer, maybeAutoDockMiniPlayer]
  );

  useEffect(() => {
    if (superAdminRedirectPending) {
      consumeSuperAdminRedirect();
      navigate('/admin');
    }
  }, [superAdminRedirectPending, consumeSuperAdminRedirect, navigate]);

  useEffect(() => {
    const onCustomNav = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail === 'string' && detail.startsWith('/')) {
        navigate(detail);
      }
    };
    window.addEventListener('twingbox:navigate', onCustomNav);
    return () => window.removeEventListener('twingbox:navigate', onCustomNav);
  }, [navigate]);

  const isPublicProtectedRoute =
    !loc.pathname.startsWith('/admin') &&
    !loc.pathname.startsWith('/studio') &&
    !loc.pathname.startsWith('/upload');

  useEffect(() => {
    const p = loc.pathname || '/';
    const siteName = (settings.siteName || 'TWING BOX').trim();
    if (p.startsWith('/watch/') || p.startsWith('/channel/') || p.startsWith('/live/') || p.startsWith('/playlist/')) {
      return;
    }
    if (p === '/shorts' || p.startsWith('/shorts/')) {
      const id = new URLSearchParams(loc.search).get('id');
      if (id) return;
      applyPageSeo({
        title: `Shorts – Quick Vertical Videos | ${siteName}`,
        description: `Swipe through trending short videos, entertainment clips, music, and creator highlights on ${siteName} Shorts.`,
        path: '/shorts',
      });
    } else if (p === '/live') {
      applyPageSeo({
        title: `Live Streams & Broadcasts | ${siteName}`,
        description: `Watch live video streams, join real-time chat, and discover upcoming creator broadcasts on ${siteName}.`,
        path: '/live',
      });
    } else if (p === '/playlists') {
      applyPageSeo({
        title: `Playlists & Collections | ${siteName}`,
        description: `Browse curated public video playlists and collections created on ${siteName}.`,
        path: '/playlists',
      });
    } else if (p === '/privacy' || p === '/privacy-policy') {
      applyPageSeo({
        title: `Privacy Policy | ${siteName}`,
        description: `Read the ${siteName} Privacy Policy to learn how we collect, use, and protect your account, uploaded content, and viewing data.`,
        path: '/privacy',
      });
    } else if (p === '/terms' || p === '/terms-of-service') {
      applyPageSeo({
        title: `Terms of Service | ${siteName}`,
        description: `Read the ${siteName} Terms of Service covering account rules, community guidelines, content ownership, and platform safety.`,
        path: '/terms',
      });
    } else if (p.startsWith('/search')) {
      const q = (new URLSearchParams(loc.search).get('q') || '').trim();
      applyPageSeo({
        title: q ? `${q} – Search | ${siteName}` : `Search Videos & Channels | ${siteName}`,
        description: q
          ? `Search results for "${q}" on ${siteName}. Watch videos, Shorts, and channels.`
          : `Search videos, Shorts, music, tutorials, and channels on ${siteName}.`,
        path: `/search${q ? `?q=${encodeURIComponent(q)}` : ''}`,
        robots: 'noindex, follow',
      });
    } else if (
      p.startsWith('/admin') ||
      p.startsWith('/studio') ||
      p.startsWith('/upload') ||
      p.startsWith('/library') ||
      p.startsWith('/subscriptions')
    ) {
      applyPageSeo({
        title: `${siteName} – Account`,
        description: `Manage your ${siteName} account, uploads, and subscriptions.`,
        path: p,
        robots: 'noindex, nofollow',
      });
    } else {
      applyPageSeo({
        title: (settings.seoTitle || `${siteName} – Watch, Upload & Stream Videos & Shorts`).trim(),
        description:
          settings.seoDescription ||
          `Watch, upload, subscribe, comment, and stream videos, Shorts, and live broadcasts on ${siteName} — Bangladesh's fast bilingual video platform.`,
        path: '/',
      });
    }
  }, [loc.pathname, loc.search, settings.seoDescription, settings.seoTitle, settings.siteName]);

  useEffect(() => {
    if (!isPublicProtectedRoute) {
      delete document.body.dataset.publicProtected;
      return;
    }
    document.body.dataset.publicProtected = 'true';

    const isAllowedTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(
        target.closest('input, textarea, select, [contenteditable="true"], [data-allow-copy]')
      );
    };

    const blockIfProtected = (e: Event) => {
      if (isAllowedTarget(e.target)) return;
      e.preventDefault();
    };

    document.addEventListener('copy', blockIfProtected, true);
    document.addEventListener('cut', blockIfProtected, true);
    document.addEventListener('selectstart', blockIfProtected, true);
    document.addEventListener('contextmenu', blockIfProtected, true);
    document.addEventListener('dragstart', blockIfProtected, true);

    return () => {
      delete document.body.dataset.publicProtected;
      document.removeEventListener('copy', blockIfProtected, true);
      document.removeEventListener('cut', blockIfProtected, true);
      document.removeEventListener('selectstart', blockIfProtected, true);
      document.removeEventListener('contextmenu', blockIfProtected, true);
      document.removeEventListener('dragstart', blockIfProtected, true);
    };
  }, [isPublicProtectedRoute]);

  const handleOpenVideo = useCallback(
    (video: VideoRecord) => {
      navigate(video.isShort ? `/shorts?id=${encodeURIComponent(video.videoId)}` : `/watch/${encodeURIComponent(video.videoId)}`);
    },
    [navigate]
  );

  const handleOpenVideoId = useCallback(
    (videoId: string) => {
      navigate(`/watch/${encodeURIComponent(videoId)}`);
    },
    [navigate]
  );

  const handleUploaded = useCallback(
    (videoId: string, isShort?: boolean) => {
      navigate(isShort ? `/shorts?id=${encodeURIComponent(videoId)}` : `/watch/${encodeURIComponent(videoId)}`);
    },
    [navigate]
  );

  const handleSearchSubmit = useCallback(
    (q: string) => {
      navigate(`/search?q=${encodeURIComponent(q)}`);
    },
    [navigate]
  );

  const isLockedDown = Boolean(
    settings.maintenanceMode || settings.temporaryShutdown || settings.emergencyLockdown
  );
  if (isLockedDown && !isAdmin && !loc.pathname.startsWith('/admin')) {
    const title = settings.emergencyLockdown
      ? 'Emergency Lockdown Active'
      : settings.temporaryShutdown
      ? 'Platform Temporarily Unavailable'
      : tr('maintenanceScreenTitle');
    const desc = settings.emergencyLockdown
      ? 'Access is temporarily restricted by platform security administrators. Please check back shortly.'
      : settings.temporaryShutdown
      ? 'The platform is temporarily offline for administrative operations.'
      : tr('maintenanceScreenDesc');
    return (
      <div className="min-h-screen flex items-center justify-center bg-white dark:bg-[#0F0F0F] p-6">
        <div className="max-w-md w-full rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#171717] p-8 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-950/40 text-amber-600 mx-auto flex items-center justify-center">
            <Wrench className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-bold">{title}</h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{desc}</p>
        </div>
      </div>
    );
  }

  const params = new URLSearchParams(loc.search);
  const watchMatch = /^\/watch\/([^/]+)/.exec(loc.pathname);
  const channelMatch = /^\/channel\/([^/]+)/.exec(loc.pathname);
  const liveMatch = /^\/live\/([^/]+)/.exec(loc.pathname);
  const playlistMatch = /^\/playlist\/([^/]+)/.exec(loc.pathname);

  let content: React.ReactNode;
  if (watchMatch) {
    const watchVideoId = decodeURIComponent(watchMatch[1]);
    content = <WatchPage key={watchVideoId} videoId={watchVideoId} onNavigate={navigate} />;
  } else if (channelMatch) {
    content = <ChannelPage channelUid={decodeURIComponent(channelMatch[1])} onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/shorts')) {
    content = <ShortsPage initialId={params.get('id') || undefined} onNavigate={navigate} />;
  } else if (liveMatch) {
    content = <LivePage streamId={decodeURIComponent(liveMatch[1])} onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/live')) {
    content = <LivePage onNavigate={navigate} />;
  } else if (playlistMatch) {
    content = <PlaylistsPage playlistId={decodeURIComponent(playlistMatch[1])} onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/playlists')) {
    content = <PlaylistsPage onNavigate={navigate} />;
  } else if (loc.pathname === '/privacy' || loc.pathname === '/privacy-policy') {
    content = <PrivacyPolicyPage onNavigate={navigate} />;
  } else if (loc.pathname === '/terms' || loc.pathname === '/terms-of-service') {
    content = <TermsPage onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/studio')) {
    content = <StudioPage onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/upload')) {
    content = (
      <UploadPage
        defaultShort={params.get('short') === '1'}
        onNavigate={navigate}
        onUploaded={handleUploaded}
      />
    );
  } else if (loc.pathname.startsWith('/subscriptions')) {
    content = <SubscriptionsPage onOpenVideo={handleOpenVideo} onNavigate={navigate} />;
  } else if (loc.pathname.startsWith('/library')) {
    content = (
      <LibraryPage
        initialTab={params.get('tab') || 'saved'}
        onOpenVideoId={handleOpenVideoId}
        onNavigate={navigate}
      />
    );
  } else if (loc.pathname.startsWith('/search')) {
    content = (
      <SearchPage
        queryText={params.get('q') || ''}
        initialType={params.get('type') || undefined}
        initialCategory={params.get('cat') || undefined}
        initialLocation={params.get('location') || undefined}
        initialTag={params.get('tag') || undefined}
        initialDate={params.get('date') || undefined}
        initialDuration={params.get('dur') || undefined}
        initialSort={params.get('sort') || undefined}
        onNavigate={navigate}
        onSearchSubmit={handleSearchSubmit}
      />
    );
  } else if (loc.pathname.startsWith('/admin')) {
    return (
      <Suspense fallback={<RouteFallback fullScreen />}>
        <AdminPage onNavigate={navigate} />
      </Suspense>
    );
  } else {
    content = <HomePage onNavigate={navigate} />;
  }

  return (
    <AppShell
      currentPath={loc.pathname}
      onNavigate={navigate}
      onSearchSubmit={handleSearchSubmit}
    >
      <Suspense fallback={<RouteFallback />}>{content}</Suspense>
      <AnnouncementVideoModal currentPath={loc.pathname} onNavigate={navigate} />
      {miniPlayer && (
        <MiniPlayer
          video={miniPlayer.video}
          startAtSec={miniPlayer.startAtSec}
          currentPath={loc.pathname}
          onExpand={(videoId, sec) => {
            closeMiniPlayer();
            const qs = sec > 2 ? `?t=${Math.floor(sec)}` : '';
            navigate(`/watch/${encodeURIComponent(videoId)}${qs}`);
          }}
          onClose={closeMiniPlayer}
        />
      )}
    </AppShell>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <UploadProvider>
          <TwingBoxRouter />
        </UploadProvider>
      </AppProvider>
    </ErrorBoundary>
  );
}
