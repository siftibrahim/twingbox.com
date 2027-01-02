import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeCheck,
  Bell,
  Camera,
  ChevronDown,
  ChevronUp,
  Eye,
  Flame,
  Heart,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MonitorUp,
  Radio,
  RefreshCw,
  Send,
  Share2,
  StopCircle,
  SwitchCamera,
  ThumbsUp,
  Trash2,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { VerificationGate } from '../components/VerificationGate';
import { mapLiveStreamDoc, tsToMs, useApp } from '../context/AppContext';
import { auth, db } from '../lib/firebase';
import { formatRelativeTime, formatViews } from '../lib/format';
import { fetchServerLiveChat, postServerLiveChat, deleteServerLiveChat } from '../lib/socialApi';
import { uploadMediaFile } from '../lib/storage';
import { applyLiveSeo } from '../lib/seo';
import type { LiveChatMessage, LiveStream } from '../types/media';

interface LivePageProps {
  streamId?: string;
  onNavigate: (to: string) => void;
}

interface FloatingReaction {
  id: string;
  kind: 'heart' | 'fire' | 'like' | 'clap';
  offsetX: number;
}

interface RoomStat {
  viewersCount: number;
  hostOnline: boolean;
  broadcasting: boolean;
  mode: string;
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ],
};

function getWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/live`;
}

export const LivePage: React.FC<LivePageProps> = ({ streamId, onNavigate }) => {
  const {
    user,
    myChannel,
    settings,
    isAdmin,
    phoneVerified,
    liveStreams,
    refreshLiveStreams,
    isSubscribed,
    toggleSubscribe,
    isChannelVerified,
    openAuthModal,
    notify,
    tr,
    lang,
  } = useApp();
  const isBn = lang === 'bn';

  // Hub filters & Go Live studio state
  const [filterTab, setFilterTab] = useState<'all' | 'live' | 'scheduled' | 'ended'>('all');
  const [roomStats, setRoomStats] = useState<Record<string, RoomStat>>({});
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [scheduledFor, setScheduledFor] = useState('');
  const [busy, setBusy] = useState(false);

  // Active stream room state
  const [activeStream, setActiveStream] = useState<LiveStream | null>(() =>
    streamId ? liveStreams.find((s) => s.streamId === streamId) || null : null
  );

  useEffect(() => {
    if (streamId && activeStream) {
      applyLiveSeo(activeStream);
    }
  }, [activeStream, streamId]);
  const [loadingRoom, setLoadingRoom] = useState(Boolean(streamId));
  const [chat, setChat] = useState<LiveChatMessage[]>([]);
  const [hostMsgIds, setHostMsgIds] = useState<Set<string>>(() => new Set());
  const [chatInput, setChatInput] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [descOpen, setDescOpen] = useState(false);
  const [likedLocal, setLikedLocal] = useState(false);

  // Real-time WebSocket & WebRTC live broadcast state
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'offline'>('offline');
  const [liveViewers, setLiveViewers] = useState(0);
  const [hostOnline, setHostOnline] = useState(false);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [broadcastMode, setBroadcastMode] = useState<'none' | 'camera' | 'screen'>('none');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(true);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [remoteMuted, setRemoteMuted] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [ownerSubsCount, setOwnerSubsCount] = useState<number>(0);
  const [mediaPermError, setMediaPermError] = useState<string>('');
  const [mediaBusy, setMediaBusy] = useState(false);

  // Refs
  const playerWrapRef = useRef<HTMLDivElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const studioVideoRef = useRef<HTMLVideoElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const peerConnsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const viewerPcRef = useRef<RTCPeerConnection | null>(null);
  const fsChatRef = useRef<LiveChatMessage[]>([]);
  const srvChatRef = useRef<LiveChatMessage[]>([]);
  const wsChatRef = useRef<LiveChatMessage[]>([]);
  const hostRoleRef = useRef(false);
  const broadcastActiveRef = useRef(false);
  const reconnectTimerRef = useRef<number | null>(null);

  const liveSystemEnabled = settings.liveEnabled !== false;
  const canGoLive = Boolean(
    user && (isAdmin || (liveSystemEnabled && (isChannelVerified(user.uid) || Boolean(myChannel?.verified))))
  );
  const screenShareSupported =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  const isHost = Boolean(user && activeStream && (user.uid === activeStream.ownerUid));
  const canModerate = Boolean(user && activeStream && (user.uid === activeStream.ownerUid || isAdmin));

  useEffect(() => {
    hostRoleRef.current = isHost;
  }, [isHost]);

  const mergeChat = useCallback(() => {
    const map = new Map<string, LiveChatMessage>();
    fsChatRef.current.forEach((m) => map.set(m.msgId, m));
    srvChatRef.current.forEach((m) => map.set(m.msgId, m));
    wsChatRef.current.forEach((m) => map.set(m.msgId, m));
    setChat(Array.from(map.values()).sort((a, b) => a.createdAtMs - b.createdAtMs));
  }, []);

  // Auto-scroll live chat to newest message
  useEffect(() => {
    if (!chatScrollRef.current) return;
    const el = chatScrollRef.current;
    el.scrollTop = el.scrollHeight;
  }, [chat.length]);

  const sendWs = useCallback((payload: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // ignore closed socket
      }
    }
  }, []);

  const spawnFloatingReaction = useCallback((kind: FloatingReaction['kind'], id?: string) => {
    const rid = id || `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const offsetX = Math.floor(Math.random() * 44) - 22;
    setReactions((prev) => [...prev.slice(-14), { id: rid, kind, offsetX }]);
    window.setTimeout(() => {
      setReactions((prev) => prev.filter((r) => r.id !== rid));
    }, 2400);
  }, []);

  const closeAllPeers = useCallback(() => {
    peerConnsRef.current.forEach((pc) => {
      try {
        pc.close();
      } catch {
        // ignore
      }
    });
    peerConnsRef.current.clear();
    if (viewerPcRef.current) {
      try {
        viewerPcRef.current.close();
      } catch {
        // ignore
      }
      viewerPcRef.current = null;
    }
    remoteStreamRef.current = null;
    setRemoteConnected(false);
  }, []);

  const stopLocalMedia = useCallback(
    (notifyRoom = true) => {
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
      broadcastActiveRef.current = false;
      setIsBroadcasting(false);
      setBroadcastMode('none');
      if (studioVideoRef.current) studioVideoRef.current.srcObject = null;
      if (hostRoleRef.current && videoElRef.current) {
        videoElRef.current.srcObject = null;
      }
      if (notifyRoom && hostRoleRef.current) {
        closeAllPeers();
        sendWs({ type: 'host-state', broadcasting: false, mode: 'none' });
      }
    },
    [closeAllPeers, sendWs]
  );

  // Clean up on unmount
  useEffect(() => {
    return () => {
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      closeAllPeers();
      wsRef.current?.close();
    };
  }, [closeAllPeers]);

  // Poll live hub viewer stats when on hub page
  useEffect(() => {
    if (streamId) return;
    let active = true;
    const loadStats = () => {
      fetch('/api/live/active-stats')
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { rooms?: Record<string, RoomStat> } | null) => {
          if (active && data?.rooms) setRoomStats(data.rooms);
        })
        .catch(() => {});
    };
    loadStats();
    const timer = window.setInterval(loadStats, 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [streamId]);

  // Track fullscreen changes
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Host: create RTCPeerConnection and send WebRTC offer to a specific viewer
  const createOfferForViewer = useCallback(
    async (viewerId: string) => {
      const localStream = localStreamRef.current;
      if (!localStream || !hostRoleRef.current) return;

      const existing = peerConnsRef.current.get(viewerId);
      if (existing) {
        try {
          existing.close();
        } catch {
          // ignore
        }
        peerConnsRef.current.delete(viewerId);
      }

      const pc = new RTCPeerConnection(RTC_CONFIG);
      peerConnsRef.current.set(viewerId, pc);

      localStream.getTracks().forEach((track) => {
        pc.addTrack(track, localStream);
      });

      pc.onicecandidate = (evt) => {
        if (evt.candidate) {
          sendWs({
            type: 'webrtc-ice',
            targetId: viewerId,
            candidate: evt.candidate,
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          peerConnsRef.current.delete(viewerId);
        }
      };

      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendWs({
          type: 'webrtc-offer',
          targetId: viewerId,
          sdp: pc.localDescription,
        });
      } catch {
        peerConnsRef.current.delete(viewerId);
        pc.close();
      }
    },
    [sendWs]
  );

  // Host: replace active tracks seamlessly across all connected viewers (e.g. flip camera / screen share)
  const replaceTracksForAllPeers = useCallback(
    (stream: MediaStream) => {
      const vTrack = stream.getVideoTracks()[0] || null;
      const aTrack = stream.getAudioTracks()[0] || null;
      peerConnsRef.current.forEach((pc) => {
        const senders = pc.getSenders();
        const vSender = senders.find((s) => s.track?.kind === 'video');
        const aSender = senders.find((s) => s.track?.kind === 'audio');
        if (vSender && vTrack) void vSender.replaceTrack(vTrack).catch(() => {});
        if (aSender && aTrack) void aSender.replaceTrack(aTrack).catch(() => {});
      });
    },
    []
  );

  // Host: start camera or screen capture with multi-tier Android-safe fallback!
  const startBroadcast = useCallback(
    async (kind: 'camera' | 'screen', overrideFacing?: 'user' | 'environment') => {
      if (mediaBusy) return;
      if (!liveSystemEnabled && !isAdmin) {
        notify(
          isBn
            ? 'লাইভ স্ট্রিমিং সাময়িকভাবে অ্যাডমিন কর্তৃক বন্ধ রাখা হয়েছে।'
            : 'Live streaming is currently disabled by the administrator.',
          'info'
        );
        return;
      }
      if (!canGoLive) {
        notify(
          isBn
            ? 'লাইভ স্ট্রিমিং শুধুমাত্র ভেরিফাইড চ্যানেলের জন্য প্রযোজ্য।'
            : 'Live streaming is only available for verified channels.',
          'info'
        );
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        const msg = isBn
          ? 'এই ব্রাউজারে ক্যামেরা সাপোর্ট করে না — অনুগ্রহ করে Chrome বা Safari (HTTPS) ব্যবহার করুন।'
          : 'Camera API is unavailable. Please open TWING BOX in Chrome or Safari over HTTPS.';
        setMediaPermError(msg);
        notify(msg, 'error');
        return;
      }

      setMediaBusy(true);
      setMediaPermError('');
      try {
        const nextFacing = overrideFacing || facingMode;
        let ms: MediaStream | null = null;
        let lastErr: unknown = null;
        let videoOnlyFallback = false;

        if (kind === 'screen') {
          if (typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
            throw new Error('SCREEN_UNSUPPORTED');
          }
          ms = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: true,
          });
        } else {
          const attempts: MediaStreamConstraints[] = [
            {
              video: {
                facingMode: nextFacing,
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
              audio: { echoCancellation: true, noiseSuppression: true },
            },
            { video: { facingMode: nextFacing }, audio: true },
            { video: true, audio: true },
            { video: true, audio: false },
          ];
          for (let i = 0; i < attempts.length; i += 1) {
            try {
              ms = await navigator.mediaDevices.getUserMedia(attempts[i]);
              if (i === attempts.length - 1) videoOnlyFallback = true;
              break;
            } catch (err) {
              lastErr = err;
              const name = (err as { name?: string })?.name || '';
              // Only stop retrying immediately if user explicitly denied permission
              if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
                break;
              }
            }
          }
          if (!ms) throw lastErr || new Error('CAMERA_FAILED');
        }

        if (videoOnlyFallback) {
          setMicEnabled(false);
          notify(
            isBn
              ? 'মাইক্রোফোন পাওয়া যায়নি — শুধু ভিডিও চালু হয়েছে।'
              : 'Microphone unavailable — broadcasting video only.',
            'info'
          );
        } else {
          setMicEnabled(true);
        }

        // Stop old stream AFTER acquiring new one so switching cameras feels instant
        const prev = localStreamRef.current;
        localStreamRef.current = ms;
        setFacingMode(nextFacing);
        setBroadcastMode(kind);
        setCamEnabled(true);
        setIsBroadcasting(true);
        broadcastActiveRef.current = true;

        ms.getVideoTracks().forEach((t) => {
          t.onended = () => {
            if (localStreamRef.current === ms) {
              stopLocalMedia(true);
            }
          };
        });

        if (videoElRef.current) {
          videoElRef.current.srcObject = ms;
          videoElRef.current.muted = true;
          void videoElRef.current.play().catch(() => {});
        }
        if (studioVideoRef.current) {
          studioVideoRef.current.srcObject = ms;
          studioVideoRef.current.muted = true;
          void studioVideoRef.current.play().catch(() => {});
        }

        if (peerConnsRef.current.size > 0) {
          replaceTracksForAllPeers(ms);
        }
        prev?.getTracks().forEach((t) => t.stop());

        if (streamId && hostRoleRef.current) {
          sendWs({ type: 'host-state', broadcasting: true, mode: kind });
        }
      } catch (err) {
        const name = (err as { name?: string })?.name || '';
        const errMsg = err instanceof Error ? err.message : '';
        let helpful: string;
        if (errMsg === 'SCREEN_UNSUPPORTED') {
          helpful = isBn
            ? 'মোবাইল ব্রাউজারে স্ক্রিন শেয়ার সাপোর্ট করে না — ক্যামেরা ব্যবহার করুন।'
            : 'Screen sharing is not supported on this mobile browser. Use Camera instead.';
        } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          helpful = isBn
            ? 'ক্যামেরা ব্লক করা আছে! ব্রাউজারের অ্যাড্রেস বারের তালা/সেটিংস আইকনে ট্যাপ করে Camera ও Microphone → Allow করে আবার চেষ্টা করুন।'
            : 'Camera/Mic is blocked! Tap the lock/settings icon in your browser address bar → Permissions → Allow Camera & Microphone, then tap Retry.';
        } else if (name === 'NotReadableError' || name === 'TrackStartError') {
          helpful = isBn
            ? 'ক্যামেরা অন্য কোনো অ্যাপে ব্যবহার হচ্ছে। সেই অ্যাপ বন্ধ করে আবার চেষ্টা করুন।'
            : 'Camera is in use by another app. Close other camera apps and try again.';
        } else if (name === 'NotFoundError') {
          helpful = isBn
            ? 'এই ডিভাইসে কোনো ক্যামেরা পাওয়া যায়নি।'
            : 'No camera device was found on this device.';
        } else {
          helpful = isBn
            ? 'ক্যামেরা চালু করা যায়নি। পেজ রিলোড করে আবার চেষ্টা করুন।'
            : 'Could not start camera. Please reload and try again.';
        }
        setMediaPermError(helpful);
        notify(helpful, 'error');
      } finally {
        setMediaBusy(false);
      }
    },
    [canGoLive, facingMode, isAdmin, isBn, liveSystemEnabled, mediaBusy, notify, replaceTracksForAllPeers, sendWs, stopLocalMedia, streamId]
  );

  // Toggle mic mute
  const toggleMic = () => {
    const ms = localStreamRef.current;
    if (!ms) return;
    const next = !micEnabled;
    ms.getAudioTracks().forEach((t) => {
      t.enabled = next;
    });
    setMicEnabled(next);
  };

  // Toggle camera video
  const toggleCam = () => {
    const ms = localStreamRef.current;
    if (!ms) return;
    const next = !camEnabled;
    ms.getVideoTracks().forEach((t) => {
      t.enabled = next;
    });
    setCamEnabled(next);
  };

  // Load active stream doc & subscribe to real-time Firestore updates + WebSocket signaling
  useEffect(() => {
    if (!streamId) {
      setActiveStream(null);
      setLoadingRoom(false);
      return;
    }

    let active = true;
    const hit = liveStreams.find((s) => s.streamId === streamId) || null;
    if (hit) {
      setActiveStream(hit);
      setLoadingRoom(false);
    } else {
      setLoadingRoom(true);
    }

    fsChatRef.current = [];
    srvChatRef.current = [];
    wsChatRef.current = [];
    setChat([]);
    setHostMsgIds(new Set());
    setDescOpen(false);
    setLikedLocal(false);

    // Fetch channel subscriber count for YouTube-style channel bar
    const loadOwnerSubs = (ownerUid: string) => {
      if (!ownerUid) return;
      getDoc(doc(db, 'channels', ownerUid))
        .then((s) => {
          if (active && s.exists()) {
            setOwnerSubsCount(Number((s.data() as Record<string, unknown>).subscribersCount || 0));
          }
        })
        .catch(() => {});
    };
    if (hit?.ownerUid) loadOwnerSubs(hit.ownerUid);

    const unsubStream = onSnapshot(
      doc(db, 'liveStreams', streamId),
      (snap) => {
        if (!active) return;
        if (snap.exists()) {
          const mapped = mapLiveStreamDoc(snap.id, snap.data() as Record<string, unknown>);
          setActiveStream(mapped);
          loadOwnerSubs(mapped.ownerUid);
        } else {
          setActiveStream(null);
        }
        setLoadingRoom(false);
      },
      () => {
        if (active) setLoadingRoom(false);
      }
    );

    // Hydrate chat history from server & Firestore
    void fetchServerLiveChat(streamId).then((msgs) => {
      if (!active) return;
      srvChatRef.current = msgs;
      mergeChat();
    });

    const unsubChat = onSnapshot(
      query(collection(db, 'liveStreams', streamId, 'chat'), orderBy('createdAt', 'asc')),
      (snap) => {
        if (!active) return;
        fsChatRef.current = snap.docs.map((d) => {
          const x = d.data() as Record<string, unknown>;
          return {
            msgId: String(x.msgId || d.id),
            streamId,
            authorUid: String(x.authorUid || ''),
            authorName: String(x.authorName || 'Viewer'),
            authorAvatar: x.authorAvatar ? String(x.authorAvatar) : undefined,
            text: String(x.text || ''),
            createdAtMs: tsToMs(x.createdAt),
          };
        });
        mergeChat();
      },
      () => {
        // Keep WS + server chat active if Firestore offline
      }
    );

    return () => {
      active = false;
      unsubStream();
      unsubChat();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamId]);

  // Real WebSocket Signaling Connection (auto-reconnects with backoff)
  useEffect(() => {
    if (!streamId || !activeStream) return;
    const streamOwnerUid = activeStream.ownerUid;
    const streamStatus = activeStream.status;
    if (streamStatus === 'ended') {
      setWsStatus('offline');
      return;
    }

    let disposed = false;
    let attempt = 0;

    const connect = async () => {
      if (disposed) return;
      setWsStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      let idToken = '';
      if (auth.currentUser) {
        try {
          idToken = await auth.currentUser.getIdToken();
        } catch {
          idToken = '';
        }
      }
      if (disposed) return;

      const ws = new WebSocket(getWsUrl());
      wsRef.current = ws;

      const role: 'host' | 'viewer' =
        user && user.uid === streamOwnerUid ? 'host' : 'viewer';

      ws.onopen = () => {
        attempt = 0;
        setWsStatus('connected');
        ws.send(
          JSON.stringify({
            type: 'join',
            streamId,
            role,
            uid: user?.uid || '',
            name: (myChannel?.name || user?.displayName || 'Viewer').slice(0, 80),
            avatar: (myChannel?.avatarUrl || user?.photoURL || '').slice(0, 500),
            token: idToken,
          })
        );
      };

      ws.onmessage = async (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data || '{}')) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(msg.type || '');

        if (type === 'welcome') {
          setLiveViewers(Number(msg.viewersCount || 0));
          setHostOnline(Boolean(msg.hostOnline));
          if (msg.role === 'host') {
            hostRoleRef.current = true;
            if (localStreamRef.current && broadcastActiveRef.current) {
              ws.send(
                JSON.stringify({
                  type: 'host-state',
                  broadcasting: true,
                  mode: localStreamRef.current.getVideoTracks()[0]?.label?.toLowerCase().includes('screen')
                    ? 'screen'
                    : 'camera',
                })
              );
              const waiting = Array.isArray(msg.viewerIds) ? (msg.viewerIds as string[]) : [];
              waiting.forEach((vid) => void createOfferForViewer(vid));
            }
          } else {
            hostRoleRef.current = false;
            setIsBroadcasting(Boolean(msg.broadcasting));
            setBroadcastMode(
              msg.mode === 'camera' || msg.mode === 'screen' ? msg.mode : 'none'
            );
          }

          if (Array.isArray(msg.recentChat)) {
            const incoming = msg.recentChat as (LiveChatMessage & { isHost?: boolean })[];
            wsChatRef.current = incoming;
            setHostMsgIds((prev) => {
              const next = new Set(prev);
              incoming.forEach((m) => {
                if (m.isHost) next.add(m.msgId);
              });
              return next;
            });
            mergeChat();
          }
          return;
        }

        if (type === 'room-state') {
          setLiveViewers(Number(msg.viewersCount || 0));
          setHostOnline(Boolean(msg.hostOnline));
          if (!hostRoleRef.current) {
            const nowBroadcasting = Boolean(msg.broadcasting);
            setIsBroadcasting(nowBroadcasting);
            setBroadcastMode(
              msg.mode === 'camera' || msg.mode === 'screen' ? msg.mode : 'none'
            );
            if (!nowBroadcasting) {
              setRemoteConnected(false);
              if (videoElRef.current) videoElRef.current.srcObject = null;
            }
          }
          return;
        }

        if (type === 'viewer-joined' && hostRoleRef.current) {
          const viewerId = String(msg.viewerId || '');
          if (viewerId && localStreamRef.current && broadcastActiveRef.current) {
            await createOfferForViewer(viewerId);
          }
          return;
        }

        if (type === 'viewer-left' && hostRoleRef.current) {
          const viewerId = String(msg.viewerId || '');
          const pc = peerConnsRef.current.get(viewerId);
          if (pc) {
            pc.close();
            peerConnsRef.current.delete(viewerId);
          }
          return;
        }

        if (type === 'webrtc-offer' && !hostRoleRef.current) {
          const fromId = String(msg.fromId || '');
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          if (!sdp) return;

          if (viewerPcRef.current) {
            viewerPcRef.current.close();
          }
          const pc = new RTCPeerConnection(RTC_CONFIG);
          viewerPcRef.current = pc;

          const inbound = new MediaStream();
          remoteStreamRef.current = inbound;

          pc.ontrack = (evt) => {
            evt.streams[0]?.getTracks().forEach((t) => {
              if (!inbound.getTracks().some((x) => x.id === t.id)) {
                inbound.addTrack(t);
              }
            });
            if (videoElRef.current) {
              videoElRef.current.srcObject = inbound;
              videoElRef.current.muted = remoteMuted;
              videoElRef.current
                .play()
                .then(() => setAutoplayBlocked(false))
                .catch(() => {
                  // Mobile autoplay policy: retry muted and show Tap to Unmute
                  if (videoElRef.current) {
                    videoElRef.current.muted = true;
                    setRemoteMuted(true);
                    void videoElRef.current.play().catch(() => {});
                    setAutoplayBlocked(true);
                  }
                });
            }
            setRemoteConnected(true);
          };

          pc.onicecandidate = (evt) => {
            if (evt.candidate) {
              sendWs({
                type: 'webrtc-ice',
                targetId: fromId,
                candidate: evt.candidate,
              });
            }
          };

          pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') {
              setRemoteConnected(true);
            } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
              setRemoteConnected(false);
            }
          };

          try {
            await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendWs({
              type: 'webrtc-answer',
              targetId: fromId,
              sdp: pc.localDescription,
            });
          } catch {
            setRemoteConnected(false);
          }
          return;
        }

        if (type === 'webrtc-answer' && hostRoleRef.current) {
          const fromId = String(msg.fromId || '');
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          const pc = peerConnsRef.current.get(fromId);
          if (pc && sdp && pc.signalingState !== 'stable') {
            try {
              await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            } catch {
              // ignore stale answer
            }
          }
          return;
        }

        if (type === 'webrtc-ice') {
          const fromId = String(msg.fromId || '');
          const candidate = msg.candidate as RTCIceCandidateInit | undefined;
          if (!candidate) return;
          const pc = hostRoleRef.current ? peerConnsRef.current.get(fromId) : viewerPcRef.current;
          if (pc) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch {
              // ignore late ICE
            }
          }
          return;
        }

        if (type === 'chat' && msg.message) {
          const incoming = msg.message as LiveChatMessage & { isHost?: boolean };
          wsChatRef.current = [
            ...wsChatRef.current.filter((m) => m.msgId !== incoming.msgId),
            incoming,
          ];
          if (incoming.isHost) {
            setHostMsgIds((prev) => new Set(prev).add(incoming.msgId));
          }
          mergeChat();
          return;
        }

        if (type === 'chat-deleted') {
          const msgId = String(msg.msgId || '');
          if (!msgId) return;
          wsChatRef.current = wsChatRef.current.filter((m) => m.msgId !== msgId);
          srvChatRef.current = srvChatRef.current.filter((m) => m.msgId !== msgId);
          fsChatRef.current = fsChatRef.current.filter((m) => m.msgId !== msgId);
          setChat((prev) => prev.filter((m) => m.msgId !== msgId));
          return;
        }

        if (type === 'reaction') {
          const rawKind = String(msg.kind || 'heart');
          const kind: FloatingReaction['kind'] =
            rawKind === 'fire' || rawKind === 'like' || rawKind === 'clap' ? rawKind : 'heart';
          spawnFloatingReaction(kind, String(msg.id || ''));
          return;
        }

        if (type === 'stream-ended') {
          setIsBroadcasting(false);
          setRemoteConnected(false);
          closeAllPeers();
          setActiveStream((prev) => (prev ? { ...prev, status: 'ended' } : prev));
          if (msg.forcedByAdmin) {
            notify(
              isBn
                ? 'অ্যাডমিন এই লাইভ স্ট্রিমটি বন্ধ করেছেন।'
                : 'This live stream was ended by an administrator.',
              'info'
            );
          }
          return;
        }

        if (type === 'error' && msg.code === 'verified_required') {
          notify(
            isBn
              ? 'লাইভ স্ট্রিমিং শুধুমাত্র ভেরিফাইড চ্যানেলের জন্য প্রযোজ্য।'
              : 'Live streaming is only available for verified channels.',
            'info'
          );
        }
      };

      ws.onclose = () => {
        if (disposed) return;
        setWsStatus('reconnecting');
        attempt += 1;
        const delay = Math.min(8000, 900 * Math.pow(1.6, attempt));
        reconnectTimerRef.current = window.setTimeout(() => void connect(), delay);
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    };

    void connect();

    return () => {
      disposed = true;
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      closeAllPeers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamId, activeStream?.ownerUid, activeStream?.status, user?.uid]);

  // Attach host's already-running preview stream to the player when entering their live room
  useEffect(() => {
    if (!streamId || !isHost || !localStreamRef.current || !videoElRef.current) return;
    videoElRef.current.srcObject = localStreamRef.current;
    videoElRef.current.muted = true;
    void videoElRef.current.play().catch(() => {});
  }, [streamId, isHost, isBroadcasting]);

  // Capture JPEG snapshot from current live video preview to use as stream thumbnail
  const captureStudioThumbnail = async (): Promise<string> => {
    const v = studioVideoRef.current || videoElRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return '';
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = Math.round((640 * v.videoHeight) / v.videoWidth);
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.8)
      );
      if (!blob) return '';
      const uploaded = await uploadMediaFile(blob, 'thumbnail', 'live-thumb.jpg');
      return uploaded.url || '';
    } catch {
      return '';
    }
  };

  const handleCreateStream = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      openAuthModal();
      return;
    }
    if (!liveSystemEnabled && !isAdmin) {
      notify(
        isBn
          ? 'লাইভ স্ট্রিমিং সাময়িকভাবে অ্যাডমিন কর্তৃক বন্ধ রাখা হয়েছে।'
          : 'Live streaming is currently disabled by the administrator.',
        'info'
      );
      return;
    }
    if (!canGoLive) {
      notify(
        isBn
          ? 'লাইভ স্ট্রিমিং শুধুমাত্র ভেরিফাইড চ্যানেলের জন্য প্রযোজ্য। চ্যানেল ভেরিফাই করে আবার চেষ্টা করুন।'
          : 'Live streaming is only available for verified channels.',
        'info'
      );
      return;
    }
    if (!isAdmin && (!user.emailVerified || !phoneVerified)) {
      notify(tr('creatorVerifyDesc'), 'info');
      return;
    }
    if (!title.trim()) return;
    setBusy(true);
    try {
      const id = `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const status = scheduledFor ? 'scheduled' : 'live';
      const thumbUrl = status === 'live' ? await captureStudioThumbnail() : '';

      await setDoc(doc(db, 'liveStreams', id), {
        streamId: id,
        ownerUid: user.uid,
        channelName: (myChannel?.name || user.displayName || 'Creator').slice(0, 80),
        channelAvatar: (myChannel?.avatarUrl || user.photoURL || '').slice(0, 500),
        title: title.trim().slice(0, 140),
        description: description.trim().slice(0, 1000),
        thumbnailUrl: thumbUrl,
        status,
        scheduledFor: scheduledFor || '',
        viewersCount: 0,
        likesCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await refreshLiveStreams();
      setCreating(false);
      setTitle('');
      setDescription('');
      setScheduledFor('');
      // Keep localStreamRef alive if host already started camera preview in studio!
      if (status === 'scheduled') {
        stopLocalMedia(false);
      }
      onNavigate(`/live/${encodeURIComponent(id)}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to start stream.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleEndStream = async () => {
    if (!activeStream) return;
    sendWs({ type: 'stream-ended' });
    stopLocalMedia(true);
    try {
      await updateDoc(doc(db, 'liveStreams', activeStream.streamId), {
        status: 'ended',
        updatedAt: serverTimestamp(),
      });
      await refreshLiveStreams();
    } catch {
      // ignore
    }
    setActiveStream((prev) => (prev ? { ...prev, status: 'ended' } : prev));
    notify(isBn ? 'লাইভ স্ট্রিম শেষ হয়েছে।' : 'Live stream ended.', 'info');
  };

  const handleGoLiveNowFromScheduled = async () => {
    if (!activeStream) return;
    try {
      await updateDoc(doc(db, 'liveStreams', activeStream.streamId), {
        status: 'live',
        updatedAt: serverTimestamp(),
      });
      setActiveStream((prev) => (prev ? { ...prev, status: 'live' } : prev));
      void refreshLiveStreams();
      await startBroadcast('camera');
    } catch {
      notify(isBn ? 'লাইভ চালু করা যায়নি।' : 'Could not go live.', 'error');
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeStream || sendingChat) return;
    if (!user) {
      openAuthModal();
      return;
    }
    const text = chatInput.trim();
    if (!text) return;
    setSendingChat(true);
    try {
      const msgId = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const authorName = (myChannel?.name || user.displayName || 'Viewer').slice(0, 80);
      const authorAvatar = (myChannel?.avatarUrl || user.photoURL || '').slice(0, 500);
      const optimistic: LiveChatMessage = {
        msgId,
        streamId: activeStream.streamId,
        authorUid: user.uid,
        authorName,
        authorAvatar: authorAvatar || undefined,
        text: text.slice(0, 400),
        createdAtMs: Date.now(),
      };
      // 0ms optimistic render + instant WebSocket fan-out
      wsChatRef.current = [...wsChatRef.current.filter((m) => m.msgId !== msgId), optimistic];
      if (isHost) setHostMsgIds((prev) => new Set(prev).add(msgId));
      mergeChat();
      setChatInput('');

      sendWs({
        type: 'chat',
        msgId,
        authorName,
        authorAvatar,
        text: text.slice(0, 400),
      });

      // Persist asynchronously so chat history survives refresh
      void postServerLiveChat(activeStream.streamId, {
        msgId,
        authorName,
        authorAvatar,
        text: text.slice(0, 400),
      }).catch(() => {});
      void setDoc(doc(db, 'liveStreams', activeStream.streamId, 'chat', msgId), {
        msgId,
        streamId: activeStream.streamId,
        authorUid: user.uid,
        authorName,
        authorAvatar,
        text: text.slice(0, 400),
        createdAt: serverTimestamp(),
      }).catch(() => {});
    } finally {
      setSendingChat(false);
    }
  };

  const handleLikeStream = async () => {
    if (!activeStream) return;
    sendWs({ type: 'reaction', kind: 'heart' });
    if (!likedLocal) {
      setLikedLocal(true);
      setActiveStream((prev) => (prev ? { ...prev, likesCount: prev.likesCount + 1 } : prev));
      await updateDoc(doc(db, 'liveStreams', activeStream.streamId), {
        likesCount: increment(1),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
  };

  const handleReaction = (kind: FloatingReaction['kind']) => {
    sendWs({ type: 'reaction', kind });
    if (wsStatus !== 'connected') {
      spawnFloatingReaction(kind);
    }
  };

  const handleShare = async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      notify(isBn ? 'লাইভ লিংক কপি হয়েছে!' : 'Live stream link copied!', 'success');
    } catch {
      notify(url, 'info');
    }
  };

  const toggleFullscreen = async () => {
    const el = playerWrapRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch {
      // ignore
    }
  };

  const filteredStreams = useMemo(() => {
    if (filterTab === 'all') return liveStreams;
    return liveStreams.filter((s) => s.status === filterTab);
  }, [filterTab, liveStreams]);

  // ---------- LIVE WATCH ROOM (YouTube Live Design) ----------
  if (streamId) {
    if (loadingRoom && !activeStream) {
      return (
        <div className="max-w-[1600px] mx-auto px-0 sm:px-6 py-0 sm:py-5 grid grid-cols-1 lg:grid-cols-3 gap-5 animate-pulse">
          <div className="lg:col-span-2 space-y-4">
            <div className="aspect-video bg-neutral-900 rounded-none sm:rounded-2xl" />
            <div className="px-4 sm:px-0 space-y-2">
              <div className="h-5 bg-neutral-200 dark:bg-neutral-800 rounded w-3/4" />
              <div className="h-4 bg-neutral-200 dark:bg-neutral-800 rounded w-1/3" />
            </div>
          </div>
          <div className="hidden lg:block h-[600px] bg-neutral-200 dark:bg-neutral-800 rounded-2xl" />
        </div>
      );
    }

    if (!activeStream) {
      return (
        <div className="max-w-lg mx-auto py-24 px-6 text-center space-y-4">
          <Radio className="w-12 h-12 text-neutral-400 mx-auto" />
          <p className="text-base font-semibold">
            {isBn ? 'লাইভ স্ট্রিমটি পাওয়া যায়নি।' : 'Live stream not found.'}
          </p>
          <button
            type="button"
            onClick={() => onNavigate('/live')}
            className="h-10 px-5 rounded-full bg-rose-600 text-white text-sm font-semibold cursor-pointer"
          >
            {isBn ? 'সব লাইভ দেখুন' : 'Browse Live Streams'}
          </button>
        </div>
      );
    }

    const subbed = isSubscribed(activeStream.ownerUid);
    const showingVideo = (isHost && isBroadcasting) || (!isHost && remoteConnected && activeStream.status === 'live');
    const displayViewers = Math.max(liveViewers, activeStream.viewersCount || 0);

    return (
      <div className="max-w-[1600px] mx-auto px-0 lg:px-6 py-0 lg:py-4 grid grid-cols-1 lg:grid-cols-3 gap-0 lg:gap-5">
        {/* Left: Player + Channel Metadata */}
        <div className="lg:col-span-2 space-y-3 lg:space-y-4">
          <div
            ref={playerWrapRef}
            className="sticky top-14 lg:static z-20 relative aspect-video bg-black rounded-none lg:rounded-2xl overflow-hidden flex items-center justify-center group"
          >
            <video
              ref={videoElRef}
              autoPlay
              playsInline
              muted={isHost ? true : remoteMuted}
              className={`w-full h-full object-contain bg-black ${showingVideo ? 'block' : 'hidden'}`}
            />

            {/* Floating Live Reaction Bursts */}
            <div className="pointer-events-none absolute right-4 bottom-16 w-20 h-48 overflow-hidden">
              {reactions.map((r) => (
                <div
                  key={r.id}
                  style={{ transform: `translateX(${r.offsetX}px)` }}
                  className="absolute bottom-0 right-4 animate-bounce text-xl drop-shadow-lg"
                >
                  {r.kind === 'heart' ? '❤️' : r.kind === 'fire' ? '🔥' : r.kind === 'clap' ? '👏' : '👍'}
                </div>
              ))}
            </div>

            {/* Placeholder / Waiting State when no video stream is active yet */}
            {!showingVideo && (
              <div className="text-center px-6 py-5 space-y-3 max-w-md text-white">
                {activeStream.thumbnailUrl && (
                  <img
                    src={activeStream.thumbnailUrl}
                    alt={activeStream.title}
                    className="absolute inset-0 w-full h-full object-cover opacity-25 blur-sm pointer-events-none"
                  />
                )}
                <div className="relative z-10 space-y-3">
                  <div className={`w-14 h-14 rounded-full mx-auto flex items-center justify-center ${
                    activeStream.status === 'live' ? 'bg-rose-600/25 ring-2 ring-rose-500/60' : 'bg-white/10'
                  }`}>
                    <Radio className={`w-7 h-7 ${activeStream.status === 'live' ? 'text-rose-500 animate-pulse' : 'text-neutral-300'}`} />
                  </div>
                  <p className="text-base font-bold">
                    {activeStream.status === 'ended'
                      ? isBn
                        ? 'এই লাইভ স্ট্রিমটি শেষ হয়েছে'
                        : 'This live stream has ended'
                      : activeStream.status === 'scheduled'
                        ? `${tr('scheduled')}: ${activeStream.scheduledFor || ''}`
                        : isHost
                          ? isBn
                            ? 'এখন লাইভে ভিডিও চালু করুন!'
                            : 'Start your live video broadcast'
                          : hostOnline && isBroadcasting
                            ? isBn
                              ? 'ভিডিও সংযোগ হচ্ছে…'
                              : 'Connecting to live video…'
                            : isBn
                              ? 'হোস্টের ভিডিওর জন্য অপেক্ষা করা হচ্ছে…'
                              : 'Waiting for host video…'}
                  </p>
                  {activeStream.status === 'live' && isHost && (
                    <div className="space-y-2.5 pt-1">
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          disabled={mediaBusy}
                          onClick={() => void startBroadcast('camera')}
                          className="inline-flex items-center gap-1.5 h-10 px-5 rounded-full bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-sm font-semibold cursor-pointer shadow-lg"
                        >
                          <Camera className="w-4 h-4" />
                          {mediaBusy ? (isBn ? 'চালু হচ্ছে…' : 'Starting…') : (isBn ? 'ক্যামেরা চালু করুন' : 'Start Camera')}
                        </button>
                        {screenShareSupported && (
                          <button
                            type="button"
                            disabled={mediaBusy}
                            onClick={() => void startBroadcast('screen')}
                            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full bg-white/15 hover:bg-white/25 disabled:opacity-60 text-white text-sm font-semibold cursor-pointer"
                          >
                            <MonitorUp className="w-4 h-4" />
                            {isBn ? 'স্ক্রিন শেয়ার' : 'Share Screen'}
                          </button>
                        )}
                      </div>
                      {mediaPermError && (
                        <p className="text-[11px] leading-snug text-amber-200 bg-black/60 border border-amber-400/30 rounded-xl px-3 py-2 max-w-sm mx-auto">
                          {mediaPermError}
                        </p>
                      )}
                    </div>
                  )}
                  {activeStream.status === 'scheduled' && isHost && (
                    <button
                      type="button"
                      onClick={() => void handleGoLiveNowFromScheduled()}
                      className="inline-flex items-center gap-1.5 h-10 px-5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold cursor-pointer"
                    >
                      <Radio className="w-4 h-4" />
                      {tr('goLive')}
                    </button>
                  )}
                  {!isHost && activeStream.status === 'live' && hostOnline && isBroadcasting && (
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-white/15 hover:bg-white/25 text-white text-xs font-semibold cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      {isBn ? 'পুনরায় সংযোগ' : 'Reconnect'}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Top-left YouTube-style LIVE + Viewer Count Badges */}
            <div className="absolute top-3 left-3 flex items-center gap-2 z-10">
              {activeStream.status === 'live' ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-rose-600 text-white text-[11px] font-bold uppercase tracking-wider shadow">
                  <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  LIVE
                </span>
              ) : (
                <span className="px-2.5 py-1 rounded bg-black/75 text-neutral-100 text-[11px] font-bold uppercase">
                  {activeStream.status}
                </span>
              )}
              {activeStream.status === 'live' && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-black/65 backdrop-blur-sm text-white text-[11px] font-semibold">
                  <Eye className="w-3.5 h-3.5" />
                  {displayViewers}
                </span>
              )}
            </div>

            {/* Top-right Connection Status Dot */}
            {activeStream.status === 'live' && (
              <div className="absolute top-3 right-3 z-10 flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded bg-black/65 backdrop-blur-sm text-[10px] font-semibold ${
                    wsStatus === 'connected' ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {wsStatus === 'connected' ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                  {wsStatus === 'connected'
                    ? isBn ? 'লাইভ' : 'Live'
                    : isBn ? 'সংযোগ হচ্ছে' : 'Syncing'}
                </span>
              </div>
            )}

            {/* Tap to Unmute Overlay (Viewer mobile autoplay fallback) */}
            {!isHost && remoteConnected && autoplayBlocked && (
              <button
                type="button"
                onClick={() => {
                  if (videoElRef.current) {
                    videoElRef.current.muted = false;
                    void videoElRef.current.play().catch(() => {});
                  }
                  setRemoteMuted(false);
                  setAutoplayBlocked(false);
                }}
                className="absolute bottom-14 left-3 z-10 inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full bg-black/80 text-white text-xs font-semibold cursor-pointer"
              >
                <VolumeX className="w-4 h-4" />
                {isBn ? 'সাউন্ড চালু করুন' : 'Tap to unmute'}
              </button>
            )}

            {/* Bottom Controls Bar */}
            <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/80 via-black/30 to-transparent px-3 py-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {!isHost ? (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !remoteMuted;
                      setRemoteMuted(next);
                      setAutoplayBlocked(false);
                      if (videoElRef.current) videoElRef.current.muted = next;
                    }}
                    className="w-9 h-9 rounded-full bg-black/50 hover:bg-black/75 text-white flex items-center justify-center cursor-pointer"
                    aria-label={remoteMuted ? 'Unmute' : 'Mute'}
                  >
                    {remoteMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                ) : (
                  isBroadcasting && (
                    <>
                      <button
                        type="button"
                        onClick={toggleMic}
                        className={`w-9 h-9 rounded-full text-white flex items-center justify-center cursor-pointer ${
                          micEnabled ? 'bg-black/55 hover:bg-black/75' : 'bg-rose-600'
                        }`}
                        aria-label={micEnabled ? 'Mute mic' : 'Unmute mic'}
                      >
                        {micEnabled ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
                      </button>
                      <button
                        type="button"
                        onClick={toggleCam}
                        className={`w-9 h-9 rounded-full text-white flex items-center justify-center cursor-pointer ${
                          camEnabled ? 'bg-black/55 hover:bg-black/75' : 'bg-rose-600'
                        }`}
                        aria-label={camEnabled ? 'Turn off camera' : 'Turn on camera'}
                      >
                        {camEnabled ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                      </button>
                      {broadcastMode === 'camera' && (
                        <button
                          type="button"
                          onClick={() =>
                            void startBroadcast('camera', facingMode === 'user' ? 'environment' : 'user')
                          }
                          className="w-9 h-9 rounded-full bg-black/55 hover:bg-black/75 text-white flex items-center justify-center cursor-pointer"
                          aria-label={isBn ? 'ক্যামেরা পরিবর্তন' : 'Switch camera'}
                        >
                          <SwitchCamera className="w-4 h-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void startBroadcast(broadcastMode === 'screen' ? 'camera' : 'screen')
                        }
                        className="h-9 px-3 rounded-full bg-black/55 hover:bg-black/75 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <MonitorUp className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">
                          {broadcastMode === 'screen' ? (isBn ? 'ক্যামেরা' : 'Camera') : (isBn ? 'স্ক্রিন' : 'Screen')}
                        </span>
                      </button>
                    </>
                  )
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {isHost && isBroadcasting && (
                  <button
                    type="button"
                    onClick={() => stopLocalMedia(true)}
                    className="h-8 px-3 rounded-full bg-black/60 hover:bg-black/80 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <VideoOff className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{isBn ? 'পজ' : 'Pause'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void toggleFullscreen()}
                  className="w-9 h-9 rounded-full bg-black/50 hover:bg-black/75 text-white flex items-center justify-center cursor-pointer"
                  aria-label="Fullscreen"
                >
                  {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>
              </div>
            </div>
          </div>

          {/* YouTube-style Title & Channel Engagement Row */}
          <div className="px-3.5 lg:px-0 space-y-3">
            <h1 className="text-lg sm:text-xl font-bold leading-snug">{activeStream.title}</h1>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => onNavigate(`/channel/${encodeURIComponent(activeStream.ownerUid)}`)}
                  className="relative w-10 h-10 rounded-full overflow-hidden bg-rose-600 text-white font-bold flex items-center justify-center shrink-0 cursor-pointer ring-2 ring-rose-500"
                >
                  {activeStream.channelAvatar ? (
                    <img src={activeStream.channelAvatar} alt={activeStream.channelName} className="w-full h-full object-cover" />
                  ) : (
                    activeStream.channelName.charAt(0).toUpperCase()
                  )}
                </button>
                <div className="min-w-0">
                  <button
                    type="button"
                    onClick={() => onNavigate(`/channel/${encodeURIComponent(activeStream.ownerUid)}`)}
                    className="font-semibold text-sm flex items-center gap-1 hover:underline truncate cursor-pointer"
                  >
                    {activeStream.channelName}
                    {isChannelVerified(activeStream.ownerUid) && (
                      <BadgeCheck className="w-4 h-4 text-sky-500 shrink-0" />
                    )}
                  </button>
                  <p className="text-xs text-neutral-500">
                    {ownerSubsCount > 0 ? `${formatViews(ownerSubsCount, lang).replace(/views|ভিউ/i, tr('subscribers'))} · ` : ''}
                    {formatRelativeTime(activeStream.createdAtMs, lang)}
                  </p>
                </div>

                {!isHost && (
                  <button
                    type="button"
                    onClick={async () => {
                      const prev = ownerSubsCount;
                      if (user?.emailVerified) {
                        setOwnerSubsCount(Math.max(0, prev + (subbed ? -1 : 1)));
                      }
                      const res = await toggleSubscribe({
                        uid: activeStream.ownerUid,
                        name: activeStream.channelName,
                        avatarUrl: activeStream.channelAvatar,
                      });
                      if (!res) setOwnerSubsCount(prev);
                    }}
                    className={`ml-1 shrink-0 h-9 px-4 rounded-full text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer transition ${
                      subbed
                        ? 'bg-neutral-200 dark:bg-neutral-800 text-neutral-900 dark:text-white'
                        : 'bg-neutral-950 dark:bg-white text-white dark:text-neutral-950'
                    }`}
                  >
                    {subbed && <Bell className="w-3.5 h-3.5" />}
                    {subbed ? tr('subscribed') : tr('subscribe')}
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => void handleLikeStream()}
                  className={`inline-flex items-center gap-1.5 h-9 px-4 rounded-full text-xs sm:text-sm font-semibold cursor-pointer transition ${
                    likedLocal
                      ? 'bg-rose-600 text-white'
                      : 'bg-neutral-100 dark:bg-neutral-800 hover:bg-neutral-200 dark:hover:bg-neutral-700'
                  }`}
                >
                  <ThumbsUp className="w-4 h-4" />
                  {activeStream.likesCount}
                </button>
                <button
                  type="button"
                  onClick={() => void handleShare()}
                  className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-neutral-100 dark:bg-neutral-800 hover:bg-neutral-200 dark:hover:bg-neutral-700 text-xs sm:text-sm font-semibold cursor-pointer"
                >
                  <Share2 className="w-4 h-4" />
                  {tr('share')}
                </button>
                {canModerate && activeStream.status !== 'ended' && (
                  <button
                    type="button"
                    onClick={() => void handleEndStream()}
                    className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs sm:text-sm font-semibold cursor-pointer"
                  >
                    <StopCircle className="w-4 h-4" />
                    {tr('endStream')}
                  </button>
                )}
              </div>
            </div>

            {/* Collapsible Description Box (YouTube style) */}
            {activeStream.description && (
              <button
                type="button"
                onClick={() => setDescOpen((v) => !v)}
                className="w-full text-left rounded-xl bg-neutral-100 dark:bg-[#1E1E1E] p-3 text-sm cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-neutral-600 dark:text-neutral-400 mb-1">
                  <span>
                    {displayViewers} {isBn ? 'জন দেখছেন' : 'watching now'} · {formatRelativeTime(activeStream.createdAtMs, lang)}
                  </span>
                  {descOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </div>
                <p className={`text-neutral-800 dark:text-neutral-200 whitespace-pre-wrap ${descOpen ? '' : 'line-clamp-2'}`}>
                  {activeStream.description}
                </p>
              </button>
            )}
          </div>
        </div>

        {/* Right / Bottom: YouTube-style Live Chat */}
        <aside className="mt-4 lg:mt-0 mx-0 lg:mx-0 rounded-none lg:rounded-2xl border-y lg:border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#121212] flex flex-col h-[420px] lg:h-[640px] overflow-hidden">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="font-bold text-sm">{tr('liveChat')}</span>
              {activeStream.status === 'live' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400 text-[10px] font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-600 animate-pulse" />
                  {liveViewers}
                </span>
              )}
            </div>
            <span className="inline-flex items-center gap-1 text-xs text-neutral-500">
              <Users className="w-3.5 h-3.5" />
              {chat.length}
            </span>
          </div>

          <div ref={chatScrollRef} className="flex-1 overflow-y-auto px-3.5 py-3 space-y-2.5">
            {chat.length === 0 ? (
              <div className="text-center py-12 space-y-2">
                <Radio className="w-8 h-8 text-neutral-300 dark:text-neutral-700 mx-auto" />
                <p className="text-xs text-neutral-500">
                  {isBn ? 'লাইভ চ্যাটে প্রথম মেসেজ পাঠান!' : 'Say hello in live chat!'}
                </p>
              </div>
            ) : (
              chat.map((m) => {
                const msgIsHost = m.authorUid === activeStream.ownerUid || hostMsgIds.has(m.msgId);
                return (
                  <div key={m.msgId} className="group flex items-start gap-2.5 text-sm">
                    <div className="w-6 h-6 rounded-full overflow-hidden bg-neutral-200 dark:bg-neutral-800 shrink-0 flex items-center justify-center text-[10px] font-bold">
                      {m.authorAvatar ? (
                        <img src={m.authorAvatar} alt={m.authorName} className="w-full h-full object-cover" />
                      ) : (
                        m.authorName.charAt(0).toUpperCase()
                      )}
                    </div>
                    <div className="flex-1 min-w-0 leading-snug">
                      <span className={`font-semibold text-xs mr-1.5 ${
                        msgIsHost
                          ? 'px-1.5 py-0.5 rounded bg-rose-600 text-white'
                          : 'text-neutral-600 dark:text-neutral-400'
                      }`}>
                        {m.authorName}
                      </span>
                      <span className="break-words text-neutral-900 dark:text-neutral-100">{m.text}</span>
                    </div>
                    {(canModerate || user?.uid === m.authorUid) && (
                      <button
                        type="button"
                        onClick={async () => {
                          sendWs({ type: 'chat-delete', msgId: m.msgId });
                          wsChatRef.current = wsChatRef.current.filter((x) => x.msgId !== m.msgId);
                          srvChatRef.current = srvChatRef.current.filter((x) => x.msgId !== m.msgId);
                          fsChatRef.current = fsChatRef.current.filter((x) => x.msgId !== m.msgId);
                          setChat((prev) => prev.filter((x) => x.msgId !== m.msgId));
                          void deleteServerLiveChat(activeStream.streamId, m.msgId).catch(() => {});
                          void deleteDoc(doc(db, 'liveStreams', activeStream.streamId, 'chat', m.msgId)).catch(() => {});
                        }}
                        className="opacity-0 group-hover:opacity-100 text-neutral-400 hover:text-rose-600 p-1 cursor-pointer shrink-0"
                        aria-label={tr('delete')}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Quick Reaction Bar */}
          {activeStream.status === 'live' && (
            <div className="px-3.5 pt-2 flex items-center gap-1.5 border-t border-neutral-100 dark:border-neutral-800/80">
              {([
                { kind: 'heart', icon: '❤️', label: 'Heart' },
                { kind: 'fire', icon: '🔥', label: 'Fire' },
                { kind: 'like', icon: '👍', label: 'Like' },
                { kind: 'clap', icon: '👏', label: 'Clap' },
              ] as const).map((r) => (
                <button
                  key={r.kind}
                  type="button"
                  onClick={() => handleReaction(r.kind)}
                  className="h-8 px-2.5 rounded-full bg-neutral-100 dark:bg-neutral-800 hover:bg-neutral-200 dark:hover:bg-neutral-700 text-sm cursor-pointer active:scale-90 transition"
                  aria-label={r.label}
                >
                  {r.icon}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void handleReaction('heart')}
                className="ml-auto text-rose-500 hover:text-rose-600 p-1.5 cursor-pointer"
                aria-label="Send heart"
              >
                <Heart className="w-4 h-4 fill-current" />
              </button>
              <button
                type="button"
                onClick={() => void handleReaction('fire')}
                className="text-amber-500 hover:text-amber-600 p-1.5 cursor-pointer"
                aria-label="Send fire"
              >
                <Flame className="w-4 h-4 fill-current" />
              </button>
            </div>
          )}

          {/* Chat Message Input */}
          <form onSubmit={handleSendChat} className="p-3 flex gap-2">
            <input
              type="text"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              disabled={activeStream.status === 'ended'}
              placeholder={
                activeStream.status === 'ended'
                  ? isBn ? 'চ্যাট বন্ধ আছে' : 'Chat is disabled'
                  : isBn ? 'লাইভ চ্যাটে লিখুন…' : 'Chat publicly…'
              }
              maxLength={400}
              className="flex-1 h-10 px-4 rounded-full bg-neutral-100 dark:bg-neutral-900 text-sm focus:outline-none focus:ring-2 focus:ring-rose-500/40 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={sendingChat || activeStream.status === 'ended'}
              className="w-10 h-10 rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center cursor-pointer disabled:opacity-50 shrink-0"
              aria-label="Send"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </aside>
      </div>
    );
  }

  // ---------- LIVE HUB (/live) — YouTube Live Hub Design ----------
  const liveCount = liveStreams.filter((s) => s.status === 'live').length;

  return (
    <div className="max-w-[1440px] mx-auto px-3.5 sm:px-6 py-5 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2.5">
            <span className="relative flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-75" />
              <span className="relative inline-flex rounded-full h-3 w-3 bg-rose-600" />
            </span>
            {tr('liveTitle')}
          </h1>
          <p className="text-sm text-neutral-500 mt-0.5">
            {isBn
              ? 'ক্যামেরা বা স্ক্রিন দিয়ে সরাসরি লাইভ করুন এবং রিয়েল-টাইমে দর্শকদের সাথে চ্যাট করুন।'
              : 'Go live with your camera or screen with real-time WebRTC video and live chat.'}
          </p>
        </div>
        <button
          type="button"
          disabled={!liveSystemEnabled && !isAdmin}
          onClick={() => {
            if (!liveSystemEnabled && !isAdmin) {
              notify(
                isBn
                  ? 'লাইভ স্ট্রিমিং সাময়িকভাবে বন্ধ রাখা হয়েছে।'
                  : 'Live streaming is currently disabled.',
                'info'
              );
              return;
            }
            if (!user) { openAuthModal(); return; }
            setCreating((v) => !v);
          }}
          className="h-10 px-5 rounded-full bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer shadow-sm"
        >
          <Radio className="w-4 h-4" />
          {!liveSystemEnabled && !isAdmin
            ? isBn ? 'লাইভ বন্ধ আছে' : 'Live Disabled'
            : tr('goLive')}
        </button>
      </div>

      {!liveSystemEnabled && (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-200 flex items-center gap-2.5">
          <Radio className="w-4 h-4 shrink-0" />
          <span>
            {isBn
              ? 'সুপার অ্যাডমিন প্যানেল থেকে লাইভ স্ট্রিমিং সাময়িকভাবে বন্ধ রাখা হয়েছে।'
              : 'Live streaming is currently turned off from the Super Admin panel.'}
            {isAdmin && (isBn ? ' (অ্যাডমিন হিসেবে আপনি এখনো টেস্ট করতে পারবেন।)' : ' (As admin, you can still test.)')}
          </span>
        </div>
      )}

      {/* Filter Pills */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
        {([
          { id: 'all', label: tr('all') },
          { id: 'live', label: `${tr('liveNow')}${liveCount > 0 ? ` (${liveCount})` : ''}` },
          { id: 'scheduled', label: tr('scheduled') },
          { id: 'ended', label: tr('ended') },
        ] as const).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setFilterTab(t.id)}
            className={`shrink-0 h-8 px-4 rounded-full text-xs font-semibold cursor-pointer transition ${
              filterTab === t.id
                ? 'bg-neutral-950 dark:bg-white text-white dark:text-neutral-950'
                : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Verified-Channel-Only Gate for Unverified Users */}
      {creating && !canGoLive && (
        <div className="rounded-2xl border border-sky-200 dark:border-sky-900/60 bg-sky-50/70 dark:bg-sky-950/25 p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
              <BadgeCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-bold text-sm text-neutral-900 dark:text-white">
                {isBn
                  ? 'লাইভ স্ট্রিমিং শুধুমাত্র ভেরিফাইড চ্যানেলের জন্য'
                  : 'Live Streaming is for Verified Channels Only'}
              </h2>
              <p className="text-xs text-neutral-600 dark:text-neutral-300 mt-1 leading-relaxed max-w-xl">
                {isBn
                  ? 'আপনার চ্যানেল ভেরিফাই (ব্লু ব্যাজ) হলেই ক্যামেরা ও লাইভ চ্যাটসহ সরাসরি লাইভে যেতে পারবেন। তবে আপনি এখনই অন্য সব ভেরিফাইড চ্যানেলের লাইভ দেখতে ও চ্যাট করতে পারবেন।'
                  : 'Get your channel verified with the blue badge to broadcast live. You can still watch and chat on any verified channel’s live stream right now.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {user && (
              <button
                type="button"
                onClick={() => onNavigate(`/channel/${encodeURIComponent(user.uid)}`)}
                className="h-9 px-4 rounded-full bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer"
              >
                {isBn ? 'চ্যানেল দেখুন' : 'View Channel'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="h-9 px-3 rounded-full bg-neutral-200/80 dark:bg-neutral-800 text-xs font-semibold cursor-pointer"
            >
              {tr('cancel')}
            </button>
          </div>
        </div>
      )}

      {/* YouTube-style Go Live Studio Drawer/Card */}
      {creating && canGoLive && (
        <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#141414] overflow-hidden shadow-lg">
          <div className="px-5 py-3.5 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
            <h2 className="font-bold text-base flex items-center gap-2">
              <Radio className="w-4 h-4 text-rose-600" />
              {isBn ? 'লাইভ স্টুডিও' : 'Go Live Studio'}
            </h2>
            <button
              type="button"
              onClick={() => {
                stopLocalMedia(false);
                setCreating(false);
              }}
              className="w-8 h-8 rounded-full hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center justify-center cursor-pointer"
              aria-label={tr('cancel')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Live Camera / Screen Preview */}
            <div className="space-y-3">
              <div className="relative aspect-video rounded-xl overflow-hidden bg-neutral-950 flex items-center justify-center">
                <video
                  ref={studioVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full object-cover ${broadcastMode !== 'none' ? 'block' : 'hidden'}`}
                />
                {broadcastMode === 'none' && (
                  <div className="text-center text-neutral-400 space-y-2 p-4">
                    <Camera className="w-10 h-10 mx-auto text-neutral-500" />
                    <p className="text-xs">
                      {isBn
                        ? 'লাইভ শুরুর আগে ক্যামেরা বা স্ক্রিন প্রিভিউ দেখুন'
                        : 'Test your camera or screen before going live'}
                    </p>
                  </div>
                )}
                {broadcastMode !== 'none' && (
                  <div className="absolute bottom-3 left-3 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={toggleMic}
                      className={`w-9 h-9 rounded-full text-white flex items-center justify-center cursor-pointer ${
                        micEnabled ? 'bg-black/60' : 'bg-rose-600'
                      }`}
                    >
                      {micEnabled ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={toggleCam}
                      className={`w-9 h-9 rounded-full text-white flex items-center justify-center cursor-pointer ${
                        camEnabled ? 'bg-black/60' : 'bg-rose-600'
                      }`}
                    >
                      {camEnabled ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                    </button>
                    {broadcastMode === 'camera' && (
                      <button
                        type="button"
                        onClick={() =>
                          void startBroadcast('camera', facingMode === 'user' ? 'environment' : 'user')
                        }
                        className="w-9 h-9 rounded-full bg-black/60 text-white flex items-center justify-center cursor-pointer"
                      >
                        <SwitchCamera className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={mediaBusy}
                  onClick={() => void startBroadcast('camera')}
                  className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-neutral-900 dark:bg-white text-white dark:text-neutral-950 text-xs font-semibold cursor-pointer disabled:opacity-60"
                >
                  <Camera className="w-4 h-4" />
                  {mediaBusy ? (isBn ? 'চালু হচ্ছে…' : 'Starting…') : (isBn ? 'ক্যামেরা' : 'Camera')}
                </button>
                {screenShareSupported && (
                  <button
                    type="button"
                    disabled={mediaBusy}
                    onClick={() => void startBroadcast('screen')}
                    className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-neutral-100 dark:bg-neutral-800 text-xs font-semibold cursor-pointer disabled:opacity-60"
                  >
                    <MonitorUp className="w-4 h-4" />
                    {isBn ? 'স্ক্রিন শেয়ার' : 'Share Screen'}
                  </button>
                )}
                {broadcastMode !== 'none' && (
                  <button
                    type="button"
                    onClick={() => stopLocalMedia(false)}
                    className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-rose-500/10 text-rose-600 text-xs font-semibold cursor-pointer"
                  >
                    <VideoOff className="w-4 h-4" />
                    {isBn ? 'বন্ধ করুন' : 'Stop'}
                  </button>
                )}
              </div>
              {mediaPermError && (
                <p className="text-xs leading-snug text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl px-3 py-2">
                  {mediaPermError}
                </p>
              )}
            </div>

            {/* Stream Details Form */}
            <div className="space-y-4">
              {!isAdmin && <VerificationGate />}
              <form onSubmit={handleCreateStream} className="space-y-3.5">
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                  maxLength={140}
                  placeholder={isBn ? 'লাইভ স্ট্রিমের শিরোনাম লিখুন…' : 'Enter live stream title…'}
                  className="w-full h-11 px-4 rounded-xl bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 text-sm focus:outline-none focus:ring-2 focus:ring-rose-500/40"
                />
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  placeholder={tr('descPlaceholder')}
                  className="w-full p-3.5 rounded-xl bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-rose-500/40"
                />
                <div>
                  <label className="text-xs font-medium text-neutral-500 mb-1 block">{tr('scheduleLabel')}</label>
                  <input
                    type="datetime-local"
                    value={scheduledFor}
                    onChange={(e) => setScheduledFor(e.target.value)}
                    className="h-10 px-3 rounded-xl bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 text-sm"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      stopLocalMedia(false);
                      setCreating(false);
                    }}
                    className="h-10 px-4 rounded-full text-sm font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                  >
                    {tr('cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="h-10 px-6 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-60 cursor-pointer"
                  >
                    <Radio className="w-4 h-4" />
                    {busy
                      ? isBn ? 'চালু হচ্ছে…' : 'Starting…'
                      : scheduledFor
                        ? tr('scheduleStream')
                        : tr('goLive')}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* YouTube-style Live Stream Cards Grid */}
      {filteredStreams.length === 0 ? (
        <div className="py-20 text-center space-y-3 border border-dashed border-neutral-300 dark:border-neutral-800 rounded-2xl">
          <Radio className="w-10 h-10 text-neutral-400 mx-auto" />
          <p className="text-sm text-neutral-500">{tr('noLiveStreams')}</p>
          <button
            type="button"
            onClick={() => (user ? setCreating(true) : openAuthModal())}
            className="h-9 px-5 rounded-full bg-rose-600 text-white text-xs font-semibold cursor-pointer"
          >
            {tr('goLive')}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-6">
          {filteredStreams.map((s) => {
            const stat = roomStats[s.streamId];
            const liveViewersNow = stat?.viewersCount ?? s.viewersCount ?? 0;
            return (
              <button
                key={s.streamId}
                type="button"
                onClick={() => onNavigate(`/live/${encodeURIComponent(s.streamId)}`)}
                className="text-left group cursor-pointer"
              >
                <div className="relative aspect-video rounded-xl overflow-hidden bg-gradient-to-br from-neutral-900 to-rose-950 flex items-center justify-center ring-0 group-hover:ring-2 group-hover:ring-rose-500 transition">
                  {s.thumbnailUrl ? (
                    <img
                      src={s.thumbnailUrl}
                      alt={s.title}
                      className="w-full h-full object-cover group-hover:scale-[1.03] transition"
                    />
                  ) : (
                    <Radio className={`w-10 h-10 ${s.status === 'live' ? 'text-rose-500 animate-pulse' : 'text-neutral-500'}`} />
                  )}
                  <div className="absolute bottom-2 left-2 flex items-center gap-1.5">
                    {s.status === 'live' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-bold uppercase tracking-wider">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                        LIVE
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded bg-black/75 text-neutral-100 text-[10px] font-bold uppercase">
                        {s.status}
                      </span>
                    )}
                    {s.status === 'live' && liveViewersNow > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/70 text-white text-[10px] font-semibold">
                        <Eye className="w-3 h-3" />
                        {liveViewersNow}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex gap-3 pt-2.5">
                  <div className={`w-9 h-9 rounded-full overflow-hidden bg-rose-600 text-white font-bold flex items-center justify-center shrink-0 ${
                    s.status === 'live' ? 'ring-2 ring-rose-500 ring-offset-2 ring-offset-white dark:ring-offset-[#0F0F0F]' : ''
                  }`}>
                    {s.channelAvatar ? (
                      <img src={s.channelAvatar} alt={s.channelName} className="w-full h-full object-cover" />
                    ) : (
                      s.channelName.charAt(0).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-sm line-clamp-2 leading-snug group-hover:text-rose-600 transition">
                      {s.title}
                    </p>
                    <p className="text-xs text-neutral-500 mt-0.5 flex items-center gap-1 truncate">
                      {s.channelName}
                      {isChannelVerified(s.ownerUid) && <BadgeCheck className="w-3.5 h-3.5 text-sky-500 shrink-0" />}
                    </p>
                    <p className="text-xs text-neutral-500">
                      {s.status === 'live'
                        ? `${liveViewersNow} ${isBn ? 'জন দেখছেন' : 'watching'}`
                        : s.status === 'scheduled'
                          ? s.scheduledFor || tr('scheduled')
                          : formatRelativeTime(s.createdAtMs, lang)}
                    </p>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
