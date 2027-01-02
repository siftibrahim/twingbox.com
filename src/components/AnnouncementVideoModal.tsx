import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BadgeCheck, ExternalLink, Megaphone, Volume2, VolumeX, X } from 'lucide-react';
import { useApp } from '../context/AppContext';

interface AnnouncementVideoModalProps {
  currentPath: string;
  onNavigate: (to: string) => void;
}

export const AnnouncementVideoModal: React.FC<AnnouncementVideoModalProps> = ({
  currentPath,
  onNavigate,
}) => {
  const {
    lang,
    user,
    videos,
    superAdminUids,
    seenAnnouncementIds,
    markAnnouncementSeen,
  } = useApp();

  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [muted, setMuted] = useState(false);
  const completedRef = useRef<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const superAdminSet = useMemo(() => new Set(superAdminUids), [superAdminUids]);

  const activeAnnouncement = useMemo(() => {
    if (superAdminSet.size === 0) return null;
    if (
      currentPath.startsWith('/admin') ||
      currentPath.startsWith('/watch/') ||
      currentPath.startsWith('/shorts') ||
      currentPath.startsWith('/live')
    ) return null;

    const candidates = videos
      .filter((v) => {
        if (!v.videoId || !v.videoUrl) return false;
        if (v.visibility !== 'public' || v.softDeleted) return false;
        if (!superAdminSet.has(v.ownerUid)) return false;
        if (user && v.ownerUid === user.uid) return false;
        if (seenAnnouncementIds.includes(v.videoId)) return false;
        if (dismissedIds.includes(v.videoId)) return false;
        if (currentPath === `/watch/${encodeURIComponent(v.videoId)}` || currentPath === `/watch/${v.videoId}`) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAtMs - a.createdAtMs);

    return candidates[0] || null;
  }, [currentPath, dismissedIds, seenAnnouncementIds, superAdminSet, user, videos]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !activeAnnouncement) return;
    el.play().catch(() => {
      // Autoplay with sound may be blocked by mobile browsers; fall back to muted autoplay.
      el.muted = true;
      setMuted(true);
      el.play().catch(() => {});
    });
  }, [activeAnnouncement?.videoId]);

  if (!activeAnnouncement) return null;

  const markComplete = () => {
    if (completedRef.current === activeAnnouncement.videoId) return;
    completedRef.current = activeAnnouncement.videoId;
    markAnnouncementSeen(activeAnnouncement.videoId);
  };

  const handleCloseLater = () => {
    setDismissedIds((prev) =>
      prev.includes(activeAnnouncement.videoId) ? prev : [...prev, activeAnnouncement.videoId]
    );
  };

  const handleOpenFull = () => {
    const target = activeAnnouncement.isShort
      ? `/shorts?id=${encodeURIComponent(activeAnnouncement.videoId)}`
      : `/watch/${encodeURIComponent(activeAnnouncement.videoId)}`;
    handleCloseLater();
    onNavigate(target);
  };

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={lang === 'bn' ? 'সুপার অ্যাডমিন অ্যানাউন্সমেন্ট ভিডিও' : 'Official Announcement Video'}
    >
      <div className="w-full max-w-2xl rounded-2xl bg-[#111111] border border-neutral-800 shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-4 py-3 flex items-center justify-between gap-3 border-b border-neutral-800/80 bg-[#161616]">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-600/20 text-rose-400 text-[11px] font-bold shrink-0">
              <Megaphone className="w-3.5 h-3.5" />
              {lang === 'bn' ? 'অ্যানাউন্সমেন্ট' : 'Announcement'}
            </span>
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-neutral-200 truncate">
              <span className="truncate">{activeAnnouncement.channelName || 'TWING BOX Official'}</span>
              <BadgeCheck className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            </span>
          </div>

          <button
            type="button"
            onClick={handleCloseLater}
            className="w-8 h-8 rounded-full hover:bg-neutral-800 text-neutral-300 flex items-center justify-center shrink-0 cursor-pointer"
            aria-label={lang === 'bn' ? 'পরে দেখুন' : 'Close for now'}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Video Player */}
        <div className="relative bg-black flex items-center justify-center overflow-hidden">
          <video
            ref={videoRef}
            key={activeAnnouncement.videoId}
            src={activeAnnouncement.videoUrl}
            poster={activeAnnouncement.thumbnailUrl || undefined}
            controls
            playsInline
            muted={muted}
            onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
            onTimeUpdate={(e) => {
              const el = e.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 3 && el.currentTime >= el.duration * 0.94) {
                markComplete();
              }
            }}
            onEnded={markComplete}
            className="w-full max-h-[60vh] object-contain bg-black"
          />
          {muted && (
            <button
              type="button"
              onClick={() => {
                const el = videoRef.current;
                if (!el) return;
                el.muted = false;
                setMuted(false);
              }}
              className="absolute top-3 left-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/75 text-white text-xs font-semibold cursor-pointer hover:bg-black/90"
            >
              <VolumeX className="w-3.5 h-3.5" />
              <span>{lang === 'bn' ? 'সাউন্ড চালু করুন' : 'Unmute'}</span>
            </button>
          )}
          {!muted && (
            <span className="pointer-events-none absolute top-3 left-3 inline-flex items-center gap-1 px-2 py-1 rounded-full bg-black/50 text-white/80 text-[10px]">
              <Volume2 className="w-3 h-3" />
            </span>
          )}
        </div>

        {/* Footer Info & Actions */}
        <div className="p-4 space-y-3 bg-[#141414]">
          <div className="space-y-1">
            <h2 className="text-sm sm:text-base font-bold text-white leading-snug line-clamp-2">
              {activeAnnouncement.title}
            </h2>
            {activeAnnouncement.description && (
              <p className="text-xs text-neutral-400 line-clamp-2">{activeAnnouncement.description}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={handleOpenFull}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-400 hover:text-sky-300 cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{lang === 'bn' ? 'ফুল পেজে দেখুন' : 'Watch full page'}</span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCloseLater}
                className="h-9 px-3.5 rounded-full bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-xs font-semibold cursor-pointer"
              >
                {lang === 'bn' ? 'পরে দেখুন' : 'Watch later'}
              </button>
              <button
                type="button"
                onClick={markComplete}
                className="h-9 px-4 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer"
              >
                {lang === 'bn' ? 'দেখা শেষ' : 'Mark watched'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
