import React, { useEffect, useMemo, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import { MessageSquare, Radio, ShieldCheck, ShieldOff, Square, Trash2 } from 'lucide-react';
import { db } from '../../lib/firebase';
import { adminApi } from '../../lib/adminApi';
import { tsToMs } from '../../context/AppContext';
import type { LiveChatMessage, LiveStream } from '../../types/media';
import {
  type AdminCommonProps,
  AdminModal,
  EmptyState,
  formatDateTime,
  formatInt,
  logClientAudit,
  SectionHeader,
  StatusText,
} from './adminUi';

interface LiveRoomStat {
  viewersCount: number;
  hostOnline: boolean;
  broadcasting: boolean;
  mode: string;
}

interface Props extends AdminCommonProps {
  streams: LiveStream[];
  liveEnabled?: boolean;
  onToggleLiveEnabled?: (next: boolean) => void;
  onRefresh: () => void;
}

export const AdminLiveView: React.FC<Props> = ({
  lang,
  adminToken,
  isFirebaseAdmin,
  actorUid,
  actorLabel,
  actorRole,
  can,
  notify,
  streams,
  liveEnabled = true,
  onToggleLiveEnabled,
  onRefresh,
  onAuditLogged,
}) => {
  const [filter, setFilter] = useState<'all' | 'live' | 'scheduled' | 'ended'>('all');
  const [chatStream, setChatStream] = useState<LiveStream | null>(null);
  const [messages, setMessages] = useState<LiveChatMessage[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [wsRooms, setWsRooms] = useState<Record<string, LiveRoomStat>>({});
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const canForceStop = can('liveStreams', 'edit');
  const canManage = can('liveStreams', 'edit') && isFirebaseAdmin;

  useEffect(() => {
    let cancelled = false;
    const loadStats = async () => {
      try {
        const resp = await fetch('/api/live/active-stats');
        if (!resp.ok) return;
        const data = (await resp.json()) as { rooms?: Record<string, LiveRoomStat> };
        if (!cancelled && data.rooms && typeof data.rooms === 'object') {
          setWsRooms(data.rooms);
        }
      } catch {
        // non-blocking stats polling
      }
    };
    void loadStats();
    const timer = window.setInterval(() => {
      void loadStats();
    }, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const liveWsTotals = useMemo(() => {
    const entries = Object.values(wsRooms);
    return {
      activeRooms: entries.filter((r) => r.broadcasting || r.hostOnline).length,
      totalViewers: entries.reduce((sum, r) => sum + (Number(r.viewersCount) || 0), 0),
    };
  }, [wsRooms]);

  const filtered = useMemo(
    () => streams.filter((s) => (filter === 'all' ? true : s.status === filter)),
    [streams, filter]
  );

  const stopStream = async (s: LiveStream) => {
    if (!canForceStop) return;
    setStoppingId(s.streamId);
    try {
      let wsEnded = false;
      try {
        await adminApi(`/api/admin/live/force-end/${encodeURIComponent(s.streamId)}`, {
          method: 'POST',
          token: adminToken,
        });
        wsEnded = true;
      } catch (err) {
        if (!isFirebaseAdmin) throw err;
      }

      if (isFirebaseAdmin) {
        await updateDoc(doc(db, 'liveStreams', s.streamId), {
          status: 'ended',
          updatedAt: serverTimestamp(),
        });
      }

      await logClientAudit({
        adminToken,
        isFirebaseAdmin,
        actorUid,
        actorRole,
        actorLabel,
        action: 'live.force_stop',
        targetType: 'liveStream',
        targetId: s.streamId,
        previousValue: s.status,
        newValue: 'ended',
      });

      setWsRooms((prev) => {
        const next = { ...prev };
        delete next[s.streamId];
        return next;
      });
      notify(
        wsEnded
          ? `Force-stopped live stream "${s.title}"`
          : `Stopped live stream "${s.title}"`,
        'success'
      );
      onRefresh();
      onAuditLogged?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to stop stream', 'error');
    } finally {
      setStoppingId(null);
    }
  };

  const suspendLiveAccess = async (ownerUid: string, channelName: string) => {
    if (!canManage) return;
    try {
      await updateDoc(doc(db, 'users', ownerUid), {
        liveDisabled: true,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'channels', ownerUid), {
        liveDisabled: true,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
      await logClientAudit({
        adminToken,
        isFirebaseAdmin,
        actorUid,
        actorRole,
        actorLabel,
        action: 'user.suspend_live',
        targetType: 'user',
        targetId: ownerUid,
        newValue: channelName,
      });
      notify(`Live access suspended for ${channelName}`, 'success');
      onAuditLogged?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed', 'error');
    }
  };

  const restoreLiveAccess = async (ownerUid: string, channelName: string) => {
    if (!canManage) return;
    try {
      await updateDoc(doc(db, 'users', ownerUid), {
        liveDisabled: false,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'channels', ownerUid), {
        liveDisabled: false,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
      await logClientAudit({
        adminToken,
        isFirebaseAdmin,
        actorUid,
        actorRole,
        actorLabel,
        action: 'user.restore_live',
        targetType: 'user',
        targetId: ownerUid,
        newValue: channelName,
      });
      notify(`Live access restored for ${channelName}`, 'success');
      onAuditLogged?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed', 'error');
    }
  };

  const openChat = async (s: LiveStream) => {
    setChatStream(s);
    setLoadingChat(true);
    try {
      const snap = await getDocs(
        query(collection(db, 'liveStreams', s.streamId, 'chat'), orderBy('createdAt', 'desc'), limit(50))
      );
      setMessages(
        snap.docs.map((d) => {
          const x = d.data() as Record<string, unknown>;
          return {
            msgId: String(x.msgId || d.id),
            streamId: s.streamId,
            authorUid: String(x.authorUid || ''),
            authorName: String(x.authorName || 'Viewer'),
            text: String(x.text || ''),
            createdAtMs: tsToMs(x.createdAt),
          };
        })
      );
    } catch {
      setMessages([]);
    } finally {
      setLoadingChat(false);
    }
  };

  const deleteChatMsg = async (streamId: string, msgId: string) => {
    if (!canManage) return;
    try {
      await deleteDoc(doc(db, 'liveStreams', streamId, 'chat', msgId));
      setMessages((prev) => prev.filter((m) => m.msgId !== msgId));
      await logClientAudit({
        adminToken,
        isFirebaseAdmin,
        actorUid,
        actorRole,
        actorLabel,
        action: 'live_chat.delete',
        targetType: 'liveChat',
        targetId: `${streamId}/${msgId}`,
      });
      notify('Chat message deleted', 'success');
      onAuditLogged?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'error');
    }
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        title={lang === 'bn' ? 'লাইভ স্ট্রিম কন্ট্রোল' : 'Live Stream Control'}
        description={
          lang === 'bn'
            ? 'লাইভ ব্রডকাস্ট মনিটর করুন, রিয়েল-টাইম WebRTC ভিউয়ার দেখুন, সুপার এডমিন থেকে যেকোনো লাইভ সাথে সাথে বন্ধ করুন ও চ্যাট মডারেট করুন।'
            : 'Monitor live broadcasts, inspect real-time WebRTC viewers, force-stop violating streams immediately, manage live access, and moderate chat.'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {onToggleLiveEnabled && (
              <button
                type="button"
                role="switch"
                aria-checked={liveEnabled}
                onClick={() => onToggleLiveEnabled(!liveEnabled)}
                className={`inline-flex items-center gap-2 h-8 px-3 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                  liveEnabled
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300'
                    : 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300'
                }`}
              >
                <span
                  className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                    liveEnabled ? 'bg-emerald-600' : 'bg-neutral-400 dark:bg-neutral-600'
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                      liveEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`}
                  />
                </span>
                <span>
                  {lang === 'bn'
                    ? `লাইভ স্ট্রিম: ${liveEnabled ? 'চালু' : 'বন্ধ'}`
                    : `Live Streams: ${liveEnabled ? 'ON' : 'OFF'}`}
                </span>
              </button>
            )}
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#141414] text-neutral-600 dark:text-neutral-300">
              <Radio className={`w-3.5 h-3.5 ${liveWsTotals.activeRooms > 0 ? 'text-rose-500 animate-pulse' : 'text-neutral-400'}`} />
              {liveWsTotals.activeRooms} active · {formatInt(liveWsTotals.totalViewers)} live WS
            </span>
            <div className="inline-flex rounded-lg border border-neutral-200 dark:border-neutral-800 p-0.5">
              {(['all', 'live', 'scheduled', 'ended'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFilter(f)}
                  className={`px-2.5 py-1 text-xs rounded-md capitalize ${
                    filter === f
                      ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                      : 'text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>
        }
      />

      {filtered.length === 0 ? (
        <EmptyState title="No live streams found" />
      ) : (
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#141414] overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="border-b border-neutral-200 dark:border-neutral-800 text-xs text-neutral-500">
              <tr>
                <th className="px-4 py-3 font-medium">Stream</th>
                <th className="px-4 py-3 font-medium">Channel</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Viewers & Likes</th>
                <th className="px-4 py-3 font-medium">Created</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {filtered.map((s) => {
                const wsRoom = wsRooms[s.streamId];
                const isWsLive = Boolean(wsRoom && (wsRoom.broadcasting || wsRoom.hostOnline));
                const displayViewers = Math.max(s.viewersCount || 0, wsRoom?.viewersCount || 0);

                return (
                  <tr key={s.streamId} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/50">
                    <td className="px-4 py-3 font-medium max-w-xs truncate">{s.title}</td>
                    <td className="px-4 py-3 text-xs text-neutral-600 dark:text-neutral-400">
                      {s.channelName}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <StatusText
                          label={s.status}
                          tone={s.status === 'live' ? 'danger' : s.status === 'scheduled' ? 'info' : 'neutral'}
                        />
                        {isWsLive && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-mono rounded bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20">
                            <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
                            {wsRoom?.broadcasting ? `LIVE WS · ${wsRoom.mode || 'cam'}` : 'HOST WS'}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                      {formatInt(displayViewers)} watching
                      {wsRoom ? ` (${formatInt(wsRoom.viewersCount)} WS)` : ''} · {formatInt(s.likesCount)} likes
                    </td>
                    <td className="px-4 py-3 text-xs font-mono text-neutral-500">
                      {formatDateTime(s.createdAtMs)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => void openChat(s)}
                          title="Moderate live chat"
                          className="p-1.5 rounded-lg hover:bg-neutral-200 dark:hover:bg-neutral-800"
                        >
                          <MessageSquare className="w-4 h-4" />
                        </button>
                        {canForceStop && (s.status !== 'ended' || isWsLive) && (
                          <button
                            type="button"
                            disabled={stoppingId === s.streamId}
                            onClick={() => void stopStream(s)}
                            title={lang === 'bn' ? 'লাইভ সাথে সাথে বন্ধ করুন' : 'Force stop stream'}
                            className="p-1.5 rounded-lg hover:bg-amber-100 dark:hover:bg-amber-950/40 text-amber-600 disabled:opacity-40"
                          >
                            <Square className="w-4 h-4" />
                          </button>
                        )}
                        {canManage && (
                          <>
                            <button
                              type="button"
                              onClick={() => void restoreLiveAccess(s.ownerUid, s.channelName)}
                              title="Restore live access"
                              className="p-1.5 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-950/40 text-emerald-600"
                            >
                              <ShieldCheck className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void suspendLiveAccess(s.ownerUid, s.channelName)}
                              title="Suspend live access"
                              className="p-1.5 rounded-lg hover:bg-rose-100 dark:hover:bg-rose-950/40 text-rose-600"
                            >
                              <ShieldOff className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <AdminModal
        open={Boolean(chatStream)}
        title={`Live Chat — ${chatStream?.title || ''}`}
        subtitle="Latest 50 messages"
        onClose={() => setChatStream(null)}
      >
        {loadingChat ? (
          <p className="text-sm text-neutral-500 py-8 text-center">Loading messages…</p>
        ) : messages.length === 0 ? (
          <EmptyState title="No chat messages recorded" />
        ) : (
          <div className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {messages.map((m) => (
              <div key={m.msgId} className="py-2.5 flex items-start justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <div className="text-xs font-mono text-neutral-500">
                    {m.authorName} · {formatDateTime(m.createdAtMs)}
                  </div>
                  <p className="text-neutral-900 dark:text-neutral-100 break-words mt-0.5">{m.text}</p>
                </div>
                {canManage && chatStream && (
                  <button
                    type="button"
                    onClick={() => void deleteChatMsg(chatStream.streamId, m.msgId)}
                    className="p-1.5 rounded-lg hover:bg-rose-100 dark:hover:bg-rose-950/40 text-rose-600 shrink-0"
                    title="Delete message"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </AdminModal>
    </div>
  );
};
