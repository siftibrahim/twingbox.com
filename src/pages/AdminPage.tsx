import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, getDocs, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import {
  Activity,
  ArrowLeft,
  Bell,
  ChevronLeft,
  ChevronRight,
  DatabaseBackup,
  DollarSign,
  Film,
  Flag,
  HardDrive,
  LayoutDashboard,
  Lock,
  LogOut,
  Megaphone,
  Menu,
  MessageCircle,
  MessageSquare,
  Moon,
  Radio,
  RefreshCw,
  ScrollText,
  Settings,
  Shield,
  ShieldCheck,
  Sun,
  Tv2,
  UserCog,
  Users,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import { db } from '../lib/firebase';
import { mapChannelDoc, mapLiveStreamDoc, mapVideoDoc, tsToMs, useApp } from '../context/AppContext';
import {
  adminApi,
  type AdminRbacMe,
  type ServerAuditLog,
  type ServerDirectoryChannel,
  type ServerDirectoryPayload,
  type ServerDirectoryUser,
  type ServerDirectoryVideo,
  type ServerHealthPayload,
  type ServerPlatformState,
} from '../lib/adminApi';
import { ADMIN_ROLE_LABELS, canPerform, type RbacAction, type RbacResource } from '../lib/rbac';
import type {
  AdPlacement,
  AdminOverviewData,
  AnnouncementRecord,
  Channel,
  LiveStream,
  MonetizationApp,
  PayoutRequest,
  ReportItem,
  TransactionRecord,
  UserProfile,
  VideoRecord,
} from '../types/media';
import { type AdminSectionKey, EmptyState } from '../components/admin/adminUi';
import { AdminDashboardView } from '../components/admin/AdminDashboardView';
import { AdminUsersView } from '../components/admin/AdminUsersView';
import { AdminChannelsView } from '../components/admin/AdminChannelsView';
import { AdminVideosView } from '../components/admin/AdminVideosView';
import { AdminShortsView } from '../components/admin/AdminShortsView';
import { AdminLiveView } from '../components/admin/AdminLiveView';
import { AdminCommentsView } from '../components/admin/AdminCommentsView';
import { AdminReportsCopyrightView } from '../components/admin/AdminReportsCopyrightView';
import { AdminMonetizationView } from '../components/admin/AdminMonetizationView';
import { AdminAdsView } from '../components/admin/AdminAdsView';
import { AdminFinanceView } from '../components/admin/AdminFinanceView';
import { AdminNotificationsView } from '../components/admin/AdminNotificationsView';
import { AdminSupportView } from '../components/admin/AdminSupportView';
import { AdminStaffView } from '../components/admin/AdminStaffView';
import { AdminStorageServerView } from '../components/admin/AdminStorageServerView';
import { AdminBackupsView } from '../components/admin/AdminBackupsView';
import { AdminSettingsControlsView } from '../components/admin/AdminSettingsControlsView';
import { AdminSecurityAuditView } from '../components/admin/AdminSecurityAuditView';

interface NavItem {
  key: AdminSectionKey;
  label: string;
  labelBn: string;
  icon: React.FC<{ className?: string }>;
  resource: RbacResource;
  group: string;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', labelBn: 'ড্যাশবোর্ড', icon: LayoutDashboard, resource: 'dashboard', group: 'Overview' },
  { key: 'users', label: 'Viewers', labelBn: 'ভিউয়ার', icon: Users, resource: 'users', group: 'Directory' },
  { key: 'channels', label: 'Channels', labelBn: 'চ্যানেল', icon: Tv2, resource: 'channels', group: 'Directory' },
  { key: 'videos', label: 'Videos', labelBn: 'ভিডিও', icon: Film, resource: 'videos', group: 'Content' },
  { key: 'shorts', label: 'Shorts', labelBn: 'শর্টস', icon: Zap, resource: 'shorts', group: 'Content' },
  { key: 'live', label: 'Live Streams', labelBn: 'লাইভ', icon: Radio, resource: 'liveStreams', group: 'Content' },
  { key: 'comments', label: 'Comments', labelBn: 'কমেন্ট', icon: MessageSquare, resource: 'comments', group: 'Content' },
  { key: 'reports', label: 'Reports & Copyright', labelBn: 'রিপোর্ট ও কপিরাইট', icon: Flag, resource: 'reports', group: 'Moderation' },
  { key: 'monetization', label: 'Monetization', labelBn: 'মনিটাইজেশন', icon: DollarSign, resource: 'monetization', group: 'Revenue' },
  { key: 'ads', label: 'Advertisements', labelBn: 'বিজ্ঞাপন', icon: Megaphone, resource: 'advertisements', group: 'Revenue' },
  { key: 'finance', label: 'Finance & Payouts', labelBn: 'আর্থিক ও পেআউট', icon: Wallet, resource: 'payments', group: 'Revenue' },
  { key: 'notifications', label: 'Notifications', labelBn: 'নোটিফিকেশন', icon: Bell, resource: 'settings', group: 'Operations' },
  { key: 'support', label: 'Support Chat', labelBn: 'সাপোর্ট চ্যাট', icon: MessageCircle, resource: 'dashboard', group: 'Operations' },
  { key: 'staff', label: 'Admins & RBAC', labelBn: 'অ্যাডমিন ও RBAC', icon: UserCog, resource: 'settings', group: 'System' },
  { key: 'storage', label: 'Storage & Server', labelBn: 'স্টোরেজ ও সার্ভার', icon: HardDrive, resource: 'settings', group: 'System' },
  { key: 'backups', label: 'Backups & Restore', labelBn: 'ব্যাকআপ ও রিস্টোর', icon: DatabaseBackup, resource: 'settings', group: 'System' },
  { key: 'settings', label: 'Settings & Controls', labelBn: 'সেটিংস ও কন্ট্রোল', icon: Settings, resource: 'settings', group: 'System' },
  { key: 'security', label: 'Security Center', labelBn: 'সিকিউরিটি', icon: ShieldCheck, resource: 'settings', group: 'Audit' },
  { key: 'audit', label: 'Audit Logs', labelBn: 'অডিট লগ', icon: ScrollText, resource: 'settings', group: 'Audit' },
];

export const AdminPage: React.FC<{ onNavigate: (to: string) => void }> = ({ onNavigate }) => {
  const {
    lang,
    setLang,
    theme,
    setTheme,
    authReady,
    user,
    isAdmin,
    isFirebaseAdmin,
    superAdminSession,
    updateSuperAdminSession,
    signOutSuperAdmin,
    openAuthModal,
    signInGoogle,
    settings,
    updateSettings,
    myChannel,
    notify,
  } = useApp();

  const [section, setSection] = useState<AdminSectionKey>('dashboard');
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  const [rbac, setRbac] = useState<AdminRbacMe | null>(null);
  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [health, setHealth] = useState<ServerHealthPayload | null>(null);
  const [platformState, setPlatformState] = useState<ServerPlatformState | null>(null);
  const [auditLogs, setAuditLogs] = useState<ServerAuditLog[]>([]);
  const [maskedPhones, setMaskedPhones] = useState<Record<string, { maskedPhone: string; verified: boolean }>>({});

  const [dirUsers, setDirUsers] = useState<ServerDirectoryUser[]>([]);
  const [dirChannels, setDirChannels] = useState<ServerDirectoryChannel[]>([]);
  const [dirVideos, setDirVideos] = useState<ServerDirectoryVideo[]>([]);

  const [users, setUsers] = useState<UserProfile[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [liveStreams, setLiveStreams] = useState<LiveStream[]>([]);
  const [reports, setReports] = useState<ReportItem[]>([]);
  const [payouts, setPayouts] = useState<PayoutRequest[]>([]);
  const [ads, setAds] = useState<AdPlacement[]>([]);
  const [monetizationApps, setMonetizationApps] = useState<MonetizationApp[]>([]);
  const [transactions, setTransactions] = useState<TransactionRecord[]>([]);
  const [announcements, setAnnouncements] = useState<AnnouncementRecord[]>([]);
  const [supportUnread, setSupportUnread] = useState(0);

  const adminToken = superAdminSession?.token;

  useEffect(() => {
    if (!isFirebaseAdmin) {
      setSupportUnread(0);
      return;
    }
    const q = query(collection(db, 'supportChats'), limit(100));
    const unsub = onSnapshot(
      q,
      (snap) => {
        let total = 0;
        for (const d of snap.docs) {
          const u = Number(d.data().unreadByAdmin || 0);
          if (u > 0) total += u;
        }
        setSupportUnread(total);
      },
      () => {
        setSupportUnread(0);
      },
    );
    return () => unsub();
  }, [isFirebaseAdmin]);

  const loadServerData = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const [rbacRes, ovRes, healthRes, stateRes, auditRes, phoneRes, dirRes] = await Promise.all([
        adminApi<AdminRbacMe>('/api/admin/rbac/me', { token: adminToken }).catch(() => null),
        adminApi<{ ok: boolean } & AdminOverviewData>('/api/admin/overview', { token: adminToken }).catch(() => null),
        adminApi<{ ok: boolean } & ServerHealthPayload>('/api/admin/server-health', { token: adminToken }).catch(() => null),
        adminApi<{ ok: boolean; state: ServerPlatformState }>('/api/admin/platform-state', { token: adminToken }).catch(() => null),
        adminApi<{ ok: boolean; logs: ServerAuditLog[] }>('/api/admin/audit-logs?limit=200', { token: adminToken }).catch(() => null),
        adminApi<{ ok: boolean; phones: Array<{ uid: string; maskedPhone: string; verified?: boolean; phoneVerified?: boolean }> }>('/api/admin/creator-phones', { token: adminToken }).catch(() => null),
        adminApi<ServerDirectoryPayload>('/api/admin/directory', { token: adminToken }).catch(() => null),
      ]);
      if (rbacRes) setRbac(rbacRes);
      if (ovRes) setOverview(ovRes);
      if (healthRes) setHealth(healthRes);
      if (stateRes?.state) setPlatformState(stateRes.state);
      if (auditRes?.logs) setAuditLogs(auditRes.logs);
      if (phoneRes?.phones) {
        const map: Record<string, { maskedPhone: string; verified: boolean }> = {};
        phoneRes.phones.forEach((p) => {
          map[p.uid] = { maskedPhone: p.maskedPhone, verified: Boolean(p.phoneVerified ?? p.verified) };
        });
        setMaskedPhones(map);
      }
      if (dirRes?.ok) {
        setDirUsers(Array.isArray(dirRes.users) ? dirRes.users : []);
        setDirChannels(Array.isArray(dirRes.channels) ? dirRes.channels : []);
        setDirVideos(Array.isArray(dirRes.videos) ? dirRes.videos : []);
      }
    } catch {
      // handled per request
    }
  }, [isAdmin, adminToken]);

  const loadAuditOnly = useCallback(async () => {
    if (!isAdmin) return;
    const res = await adminApi<{ ok: boolean; logs: ServerAuditLog[] }>('/api/admin/audit-logs?limit=200', {
      token: adminToken,
    }).catch(() => null);
    if (res?.logs) setAuditLogs(res.logs);
  }, [isAdmin, adminToken]);

  const loadFirestoreData = useCallback(async () => {
    if (!isFirebaseAdmin) return;
    try {
      const [
        usersSnap,
        channelsSnap,
        videosSnap,
        liveSnap,
        reportsSnap,
        payoutsSnap,
        adsSnap,
        monoSnap,
        txSnap,
        annSnap,
      ] = await Promise.all([
        getDocs(query(collection(db, 'users'), limit(200))).catch(() => null),
        getDocs(query(collection(db, 'channels'), limit(200))).catch(() => null),
        getDocs(query(collection(db, 'videos'), orderBy('createdAt', 'desc'), limit(200))).catch(() =>
          getDocs(query(collection(db, 'videos'), limit(200))).catch(() => null)
        ),
        getDocs(query(collection(db, 'liveStreams'), limit(100))).catch(() => null),
        getDocs(query(collection(db, 'reports'), limit(200))).catch(() => null),
        getDocs(query(collection(db, 'payoutRequests'), limit(200))).catch(() => null),
        getDocs(query(collection(db, 'advertisements'), limit(100))).catch(() => null),
        getDocs(query(collection(db, 'monetizationApps'), limit(100))).catch(() => null),
        getDocs(query(collection(db, 'transactions'), orderBy('createdAt', 'desc'), limit(200))).catch(() =>
          getDocs(query(collection(db, 'transactions'), limit(200))).catch(() => null)
        ),
        getDocs(query(collection(db, 'announcements'), orderBy('createdAt', 'desc'), limit(100))).catch(() =>
          getDocs(query(collection(db, 'announcements'), limit(100))).catch(() => null)
        ),
      ]);

      if (usersSnap) {
        setUsers(
          usersSnap.docs.map((d) => {
            const x = d.data() as Record<string, unknown>;
            return {
              uid: String(x.uid || d.id),
              displayName: String(x.displayName || 'User'),
              photoURL: x.photoURL ? String(x.photoURL) : undefined,
              role: x.role === 'admin' ? 'admin' : 'user',
              language: x.language === 'en' ? 'en' : 'bn',
              theme: x.theme === 'dark' ? 'dark' : 'light',
              historyPaused: Boolean(x.historyPaused),
              suspended: Boolean(x.suspended),
              banned: Boolean(x.banned),
              banReason: x.banReason ? String(x.banReason) : undefined,
              commentsDisabled: Boolean(x.commentsDisabled),
              shortsDisabled: Boolean(x.shortsDisabled),
              liveDisabled: Boolean(x.liveDisabled),
              createdAtMs: tsToMs(x.createdAt),
              updatedAtMs: tsToMs(x.updatedAt),
            };
          })
        );
      }

      if (channelsSnap) {
        setChannels(
          channelsSnap.docs.map((d) => {
            const x = d.data() as Record<string, unknown>;
            return {
              ...mapChannelDoc(d.id, x),
              monetized: Boolean(x.monetized),
              monetizationStatus: x.monetizationStatus
                ? (String(x.monetizationStatus) as Channel['monetizationStatus'])
                : undefined,
              shortsDisabled: Boolean(x.shortsDisabled),
              liveDisabled: Boolean(x.liveDisabled),
              commentsDisabled: Boolean(x.commentsDisabled),
              restrictionsNote: x.restrictionsNote ? String(x.restrictionsNote) : undefined,
            };
          })
        );
      }

      if (videosSnap) {
        setVideos(
          videosSnap.docs
            .map((d) => {
              const x = d.data() as Record<string, unknown>;
              return {
                ...mapVideoDoc(d.id, x),
                softDeleted: Boolean(x.softDeleted),
                moderationNote: x.moderationNote ? String(x.moderationNote) : undefined,
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
        );
      }

      if (liveSnap) {
        setLiveStreams(liveSnap.docs.map((d) => mapLiveStreamDoc(d.id, d.data() as Record<string, unknown>)));
      }

      if (reportsSnap) {
        setReports(
          reportsSnap.docs
            .map((d) => {
              const x = d.data() as Record<string, unknown>;
              return {
                reportId: String(x.reportId || d.id),
                reporterUid: String(x.reporterUid || ''),
                targetType: (String(x.targetType || 'video') as ReportItem['targetType']),
                targetId: String(x.targetId || ''),
                targetTitle: x.targetTitle ? String(x.targetTitle) : undefined,
                reason: String(x.reason || ''),
                details: x.details ? String(x.details) : undefined,
                status: (x.status === 'resolved' || x.status === 'dismissed' ? x.status : 'open') as ReportItem['status'],
                category: x.category ? (String(x.category) as ReportItem['category']) : undefined,
                resolutionNote: x.resolutionNote ? String(x.resolutionNote) : undefined,
                createdAtMs: tsToMs(x.createdAt),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
        );
      }

      if (payoutsSnap) {
        setPayouts(
          payoutsSnap.docs
            .map((d) => {
              const x = d.data() as Record<string, unknown>;
              return {
                requestId: String(x.requestId || d.id),
                ownerUid: String(x.ownerUid || ''),
                channelName: String(x.channelName || 'Creator'),
                amountUsd: Number(x.amountUsd || 0),
                method: String(x.method || 'Bank'),
                accountNote: x.accountNote ? String(x.accountNote) : undefined,
                status: (x.status === 'approved' || x.status === 'rejected' ? x.status : 'pending') as PayoutRequest['status'],
                createdAtMs: tsToMs(x.createdAt),
                updatedAtMs: tsToMs(x.updatedAt),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
        );
      }

      if (adsSnap) {
        setAds(
          adsSnap.docs.map((d) => {
            const x = d.data() as Record<string, unknown>;
            return {
              adId: d.id,
              name: String(x.name || 'Ad'),
              format: (String(x.format || 'banner') as AdPlacement['format']),
              network: String(x.network || 'custom'),
              placement: String(x.placement || 'home_top'),
              slotId: x.slotId ? String(x.slotId) : undefined,
              targetUrl: x.targetUrl ? String(x.targetUrl) : undefined,
              imageUrl: x.imageUrl ? String(x.imageUrl) : undefined,
              enabled: Boolean(x.enabled),
              frequencyMin: x.frequencyMin ? Number(x.frequencyMin) : undefined,
              impressions: Number(x.impressions || 0),
              clicks: Number(x.clicks || 0),
              revenueUsd: Number(x.revenueUsd || 0),
              createdAtMs: tsToMs(x.createdAt),
              updatedAtMs: tsToMs(x.updatedAt),
            };
          })
        );
      }

      if (monoSnap) {
        setMonetizationApps(
          monoSnap.docs.map((d) => {
            const x = d.data() as Record<string, unknown>;
            return {
              appId: d.id,
              ownerUid: String(x.ownerUid || ''),
              channelName: String(x.channelName || 'Channel'),
              subscribersCount: Number(x.subscribersCount || 0),
              watchHours: Number(x.watchHours || 0),
              status: (String(x.status || 'pending') as MonetizationApp['status']),
              reviewNote: x.reviewNote ? String(x.reviewNote) : undefined,
              createdAtMs: tsToMs(x.createdAt),
              updatedAtMs: tsToMs(x.updatedAt),
            };
          })
        );
      }

      if (txSnap) {
        setTransactions(
          txSnap.docs
            .map((d) => {
              const x = d.data() as Record<string, unknown>;
              return {
                txId: d.id,
                ownerUid: x.ownerUid ? String(x.ownerUid) : undefined,
                type: (String(x.type || 'adjustment') as TransactionRecord['type']),
                amountUsd: Number(x.amountUsd || 0),
                note: x.note ? String(x.note) : undefined,
                actorUid: String(x.actorUid || ''),
                createdAtMs: tsToMs(x.createdAt),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
        );
      }

      if (annSnap) {
        setAnnouncements(
          annSnap.docs
            .map((d) => {
              const x = d.data() as Record<string, unknown>;
              return {
                announcementId: d.id,
                title: String(x.title || ''),
                message: String(x.message || ''),
                audience: (String(x.audience || 'all') as AnnouncementRecord['audience']),
                type: (String(x.type || 'system') as AnnouncementRecord['type']),
                scheduledFor: x.scheduledFor ? String(x.scheduledFor) : undefined,
                sentCount: Number(x.sentCount || 0),
                createdBy: String(x.createdBy || 'Admin'),
                createdAtMs: tsToMs(x.createdAt),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
        );
      }

      // Keep server directory hydrated with real Firestore names/channels whenever Firebase Admin loads data
      if (usersSnap || channelsSnap) {
        void adminApi('/api/admin/directory/bulk-sync', {
          method: 'POST',
          token: adminToken,
          body: {
            users: (usersSnap?.docs || []).map((d) => ({ uid: d.id, ...(d.data() as Record<string, unknown>) })),
            channels: (channelsSnap?.docs || []).map((d) => ({ uid: d.id, ...(d.data() as Record<string, unknown>) })),
          },
        }).catch(() => {});
      }
    } catch {
      // handled per collection
    }
  }, [isFirebaseAdmin, adminToken]);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([loadServerData(), loadFirestoreData()]);
    } finally {
      setLoading(false);
    }
  }, [loadServerData, loadFirestoreData]);

  const mergedUsers = useMemo<UserProfile[]>(() => {
    const map = new Map<string, UserProfile>();
    const fsChMap = new Map(channels.map((c) => [c.uid, c]));

    users.forEach((u) => {
      const phone = maskedPhones[u.uid];
      const ch = fsChMap.get(u.uid);
      const isChannelOwner = Boolean(ch?.verified || ch?.ownerVerified);
      map.set(u.uid, {
        ...u,
        phoneVerified: Boolean(phone?.verified),
        maskedPhone: phone?.maskedPhone || u.maskedPhone,
        isChannelOwner,
        accountType: isChannelOwner ? 'channel_owner' : 'user',
        source: 'firestore',
      });
    });

    dirUsers.forEach((du) => {
      const existing = map.get(du.uid);
      const ch = fsChMap.get(du.uid);
      const isChannelOwner = Boolean(du.isChannelOwner || ch?.verified || existing?.adminVerified);
      const createdMs = Date.parse(du.createdAt) || 0;
      const updatedMs = Date.parse(du.updatedAt) || createdMs;

      if (existing) {
        map.set(du.uid, {
          ...existing,
          displayName: existing.displayName || du.displayName,
          photoURL: existing.photoURL || du.photoURL,
          emailMasked: du.emailMasked || existing.emailMasked,
          fullEmail: du.fullEmail || existing.fullEmail,
          maskedPhone: du.maskedPhone || existing.maskedPhone,
          fullPhone: du.fullPhone || existing.fullPhone,
          emailVerified: Boolean(du.emailVerified || existing.emailVerified),
          phoneVerified: Boolean(du.phoneVerified || existing.phoneVerified),
          adminVerified: Boolean(du.adminVerified || existing.adminVerified),
          isChannelOwner,
          accountType: isChannelOwner ? 'channel_owner' : 'user',
          suspended: Boolean(existing.suspended || du.suspended),
          banned: Boolean(existing.banned || du.banned),
          banReason: existing.banReason || du.banReason,
          commentsDisabled: Boolean(existing.commentsDisabled || du.commentsDisabled),
          shortsDisabled: Boolean(existing.shortsDisabled || du.shortsDisabled),
          liveDisabled: Boolean(existing.liveDisabled || du.liveDisabled),
          namePendingSync: Boolean(du.namePendingSync && !existing.displayName),
          lastIp: du.lastIp || existing.lastIp,
          lastLocation: du.lastLocation || existing.lastLocation,
          lastDevice: du.lastDevice || existing.lastDevice,
          lastOriginAt: du.lastOriginAt || existing.lastOriginAt,
          createdAtMs: existing.createdAtMs || createdMs,
          updatedAtMs: Math.max(existing.updatedAtMs || 0, updatedMs),
        });
      } else {
        map.set(du.uid, {
          uid: du.uid,
          displayName: du.displayName || 'Name Pending Sync',
          photoURL: du.photoURL,
          role: du.role === 'admin' ? 'admin' : 'user',
          accountType: isChannelOwner ? 'channel_owner' : 'user',
          isChannelOwner,
          emailVerified: Boolean(du.emailVerified),
          phoneVerified: Boolean(du.phoneVerified),
          adminVerified: Boolean(du.adminVerified),
          emailMasked: du.emailMasked,
          fullEmail: du.fullEmail,
          maskedPhone: du.maskedPhone || maskedPhones[du.uid]?.maskedPhone,
          fullPhone: du.fullPhone,
          source: 'server_directory',
          language: du.language === 'en' ? 'en' : 'bn',
          theme: du.theme === 'dark' ? 'dark' : 'light',
          suspended: Boolean(du.suspended),
          banned: Boolean(du.banned),
          banReason: du.banReason,
          commentsDisabled: Boolean(du.commentsDisabled),
          shortsDisabled: Boolean(du.shortsDisabled),
          liveDisabled: Boolean(du.liveDisabled),
          namePendingSync: Boolean(du.namePendingSync),
          lastIp: du.lastIp,
          lastLocation: du.lastLocation,
          lastDevice: du.lastDevice,
          lastOriginAt: du.lastOriginAt,
          createdAtMs: createdMs,
          updatedAtMs: updatedMs,
        });
      }
    });

    return Array.from(map.values()).sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
  }, [users, dirUsers, channels, maskedPhones]);

  const mergedChannels = useMemo<Channel[]>(() => {
    const map = new Map<string, Channel>();
    const userMap = new Map(mergedUsers.map((u) => [u.uid, u]));

    channels.forEach((c) => {
      const u = userMap.get(c.uid);
      const ownerVerified = Boolean(c.verified || u?.isChannelOwner);
      map.set(c.uid, {
        ...c,
        ownerVerified,
        emailVerified: Boolean(u?.emailVerified),
        phoneVerified: Boolean(u?.phoneVerified),
        accountType: ownerVerified ? 'channel_owner' : 'user',
        source: 'firestore',
      });
    });

    dirChannels.forEach((dc) => {
      const existing = map.get(dc.uid);
      const u = userMap.get(dc.uid);
      const ownerVerified = Boolean(dc.ownerVerified || dc.verified || existing?.verified || u?.isChannelOwner);
      const createdMs = Date.parse(dc.createdAt) || 0;
      const updatedMs = Date.parse(dc.updatedAt) || createdMs;

      if (existing) {
        map.set(dc.uid, {
          ...existing,
          verified: Boolean(existing.verified || dc.verified),
          ownerVerified,
          emailVerified: Boolean(dc.emailVerified || existing.emailVerified || u?.emailVerified),
          phoneVerified: Boolean(dc.phoneVerified || existing.phoneVerified || u?.phoneVerified),
          accountType: ownerVerified ? 'channel_owner' : 'user',
          suspended: Boolean(existing.suspended || dc.suspended),
          monetized: Boolean(existing.monetized || dc.monetized),
          monetizationStatus: existing.monetizationStatus || dc.monetizationStatus,
          shortsDisabled: Boolean(existing.shortsDisabled || dc.shortsDisabled),
          liveDisabled: Boolean(existing.liveDisabled || dc.liveDisabled),
          commentsDisabled: Boolean(existing.commentsDisabled || dc.commentsDisabled),
          restrictionsNote: existing.restrictionsNote || dc.restrictionsNote,
          namePendingSync: Boolean(dc.namePendingSync && !existing.name),
          lastIp: dc.lastIp || existing.lastIp || u?.lastIp,
          lastLocation: dc.lastLocation || existing.lastLocation || u?.lastLocation,
          lastDevice: dc.lastDevice || existing.lastDevice || u?.lastDevice,
          lastOriginAt: dc.lastOriginAt || existing.lastOriginAt || u?.lastOriginAt,
        });
      } else {
        map.set(dc.uid, {
          uid: dc.uid,
          name: dc.name || 'Name Pending Sync',
          handle: dc.handle || '',
          description: dc.description || '',
          avatarUrl: dc.avatarUrl,
          bannerUrl: dc.bannerUrl,
          subscribersCount: Number(dc.subscribersCount || 0),
          videosCount: Number(dc.videosCount || 0),
          verified: Boolean(dc.verified),
          ownerVerified,
          emailVerified: Boolean(dc.emailVerified || u?.emailVerified),
          phoneVerified: Boolean(dc.phoneVerified || u?.phoneVerified),
          accountType: ownerVerified ? 'channel_owner' : 'user',
          source: 'server_directory',
          suspended: Boolean(dc.suspended),
          monetized: Boolean(dc.monetized),
          monetizationStatus: dc.monetizationStatus,
          shortsDisabled: Boolean(dc.shortsDisabled),
          liveDisabled: Boolean(dc.liveDisabled),
          commentsDisabled: Boolean(dc.commentsDisabled),
          restrictionsNote: dc.restrictionsNote,
          namePendingSync: Boolean(dc.namePendingSync),
          lastIp: dc.lastIp || u?.lastIp,
          lastLocation: dc.lastLocation || u?.lastLocation,
          lastDevice: dc.lastDevice || u?.lastDevice,
          lastOriginAt: dc.lastOriginAt || u?.lastOriginAt,
          createdAt: createdMs,
          updatedAt: updatedMs,
        });
      }
    });

    return Array.from(map.values()).sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  }, [channels, dirChannels, mergedUsers]);

  const isAccountFullyVerified = useCallback((u?: UserProfile, ch?: Channel) => {
    const emailOk = Boolean(u?.emailVerified || ch?.emailVerified);
    const phoneOk = Boolean(u?.phoneVerified || ch?.phoneVerified);
    const adminOk = Boolean(u?.adminVerified || ch?.verified || u?.role === 'admin');
    return Boolean(adminOk || (emailOk && phoneOk));
  }, []);

  const viewerUsers = useMemo<UserProfile[]>(() => {
    const chMap = new Map(mergedChannels.map((c) => [c.uid, c]));
    return mergedUsers.filter((u) => !isAccountFullyVerified(u, chMap.get(u.uid)));
  }, [mergedUsers, mergedChannels, isAccountFullyVerified]);

  const verifiedChannels = useMemo<Channel[]>(() => {
    const uMap = new Map(mergedUsers.map((u) => [u.uid, u]));
    const chMap = new Map(mergedChannels.map((c) => [c.uid, c]));
    const list: Channel[] = mergedChannels.filter((c) => isAccountFullyVerified(uMap.get(c.uid), c));
    const existingIds = new Set(list.map((c) => c.uid));
    mergedUsers.forEach((u) => {
      if (existingIds.has(u.uid)) return;
      const existingCh = chMap.get(u.uid);
      if (!isAccountFullyVerified(u, existingCh)) return;
      list.push({
        uid: u.uid,
        name: u.displayName || 'Creator',
        handle: '',
        description: '',
        avatarUrl: u.photoURL,
        subscribersCount: 0,
        videosCount: 0,
        verified: Boolean(u.adminVerified),
        ownerVerified: true,
        emailVerified: Boolean(u.emailVerified),
        phoneVerified: Boolean(u.phoneVerified),
        accountType: 'channel_owner',
        source: u.source,
        suspended: Boolean(u.suspended || u.banned),
        createdAt: u.createdAtMs,
        updatedAt: u.updatedAtMs,
      });
    });
    return list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  }, [mergedChannels, mergedUsers, isAccountFullyVerified]);

  const mergedVideos = useMemo<VideoRecord[]>(() => {
    const map = new Map<string, VideoRecord>();
    const chMap = new Map(mergedChannels.map((c) => [c.uid, c]));
    const dirVidMap = new Map(dirVideos.map((dv) => [dv.videoId, dv]));

    videos.forEach((v) => {
      const ch = chMap.get(v.ownerUid);
      const dv = dirVidMap.get(v.videoId);
      map.set(v.videoId, {
        ...v,
        ownerVerified: Boolean(ch?.ownerVerified || ch?.verified || v.ownerVerified),
        publishOrigin: dv?.publishOrigin,
        publishHistory: dv?.publishHistory,
        source: 'firestore',
      });
    });

    dirVideos.forEach((dv) => {
      if (map.has(dv.videoId)) return;
      const createdMs = Date.parse(dv.createdAt) || 0;
      const updatedMs = Date.parse(dv.updatedAt) || createdMs;
      map.set(dv.videoId, {
        videoId: dv.videoId,
        ownerUid: dv.ownerUid,
        channelName: dv.channelName || 'Channel',
        channelHandle: dv.channelHandle,
        channelAvatar: dv.channelAvatar,
        title: dv.title || 'Untitled',
        description: dv.description || '',
        category: (dv.category || 'entertainment') as VideoRecord['category'],
        tags: Array.isArray(dv.tags) ? dv.tags : [],
        videoFileId: dv.videoFileId || '',
        videoUrl: dv.videoUrl || '',
        thumbnailUrl: dv.thumbnailUrl || '',
        isShort: Boolean(dv.isShort),
        scheduledAt: dv.scheduledAt,
        durationSec: Number(dv.durationSec || 0),
        fileSizeBytes: Number(dv.fileSizeBytes || 0),
        mimeType: (dv.mimeType || 'video/mp4') as VideoRecord['mimeType'],
        visibility: dv.visibility || 'public',
        allowDownload: Boolean(dv.allowDownload),
        views: Number(dv.views || 0),
        likesCount: Number(dv.likesCount || 0),
        dislikesCount: 0,
        commentsCount: Number(dv.commentsCount || 0),
        softDeleted: Boolean(dv.softDeleted),
        moderationNote: dv.moderationNote,
        ownerVerified: Boolean(dv.ownerVerified),
        publishOrigin: dv.publishOrigin,
        publishHistory: dv.publishHistory,
        source: 'server_directory',
        createdAtMs: createdMs,
        updatedAtMs: updatedMs,
      });
    });

    return Array.from(map.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [videos, dirVideos, mergedChannels]);

  useEffect(() => {
    if (isAdmin) void refreshAll();
  }, [isAdmin, refreshAll]);

  const can = useCallback(
    (resource: RbacResource, action: RbacAction) => {
      if (superAdminSession && !rbac) return true;
      return canPerform(rbac?.permissions, rbac?.role, resource, action);
    },
    [rbac, superAdminSession]
  );

  const visibleNav = useMemo(
    () => NAV_ITEMS.filter((item) => can(item.resource, 'view')),
    [can]
  );

  const currentNav = useMemo(
    () => NAV_ITEMS.find((n) => n.key === section) || NAV_ITEMS[0],
    [section]
  );

  const groupedNav = useMemo(() => {
    const groups: { name: string; items: NavItem[] }[] = [];
    for (const item of visibleNav) {
      let g = groups.find((x) => x.name === item.group);
      if (!g) {
        g = { name: item.group, items: [] };
        groups.push(g);
      }
      g.items.push(item);
    }
    return groups;
  }, [visibleNav]);

  const actorUid = user?.uid || (superAdminSession ? 'super_admin_otp' : 'admin');
  const actorLabel =
    user?.email || (superAdminSession ? `Super Admin (${superAdminSession.maskedPhone})` : 'Admin');
  const actorRole = rbac?.role || (superAdminSession ? 'super_admin' : 'admin');
  const isPrimarySuperAdmin = Boolean(rbac?.isPrimarySuperAdmin || superAdminSession);

  if (!authReady && !superAdminSession) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-neutral-50 dark:bg-[#0b0b0b] text-sm text-neutral-500">
        Verifying admin session…
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-neutral-50 dark:bg-[#0b0b0b] p-6">
        <div className="max-w-md w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#141414] p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 mx-auto flex items-center justify-center">
            <Lock className="w-5 h-5 text-neutral-700 dark:text-neutral-300" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">
              {lang === 'bn' ? 'সুপার অ্যাডমিন অ্যাক্সেস প্রয়োজন' : 'Super Admin Access Required'}
            </h1>
            <p className="text-sm text-neutral-500 dark:text-neutral-400 mt-1">
              {lang === 'bn'
                ? 'কন্ট্রোল প্যানেলে প্রবেশ করতে অনুমোদিত মোবাইল OTP অথবা অ্যাডমিন অ্যাকাউন্ট দিয়ে সাইন ইন করুন।'
                : 'Sign in using the authorized Super Admin Mobile OTP or verified Admin account.'}
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-2 justify-center pt-2">
            <button
              type="button"
              onClick={openAuthModal}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900"
            >
              {lang === 'bn' ? 'সাইন ইন করুন' : 'Sign In'}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="px-4 py-2 text-sm font-medium rounded-lg border border-neutral-300 dark:border-neutral-700"
            >
              {lang === 'bn' ? 'হোমে ফিরে যান' : 'Back to Site'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const commonProps = {
    lang,
    adminToken,
    isFirebaseAdmin,
    isPrimarySuperAdmin,
    actorUid,
    actorLabel,
    actorRole,
    can,
    notify,
    onNavigate,
    onAuditLogged: () => void loadAuditOnly(),
  };

  const renderSidebarContent = (isMobile = false) => (
    <div className="flex flex-col h-full bg-white dark:bg-[#111111] border-r border-neutral-200 dark:border-neutral-800">
      <div className="h-14 px-3.5 flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 shrink-0">
        {(!collapsed || isMobile) && (
          <div className="flex items-center gap-2 min-w-0">
            <Shield className="w-5 h-5 text-neutral-900 dark:text-neutral-100 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold truncate">{settings.siteName || 'TWING BOX'}</div>
              <div className="text-[11px] font-mono text-neutral-500 truncate">Control Center</div>
            </div>
          </div>
        )}
        {isMobile ? (
          <button type="button" onClick={() => setMobileOpen(false)} className="p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <X className="w-4 h-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 mx-auto"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-4">
        {groupedNav.map((group) => (
          <div key={group.name}>
            {(!collapsed || isMobile) && (
              <div className="px-2.5 mb-1 text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                {group.name}
              </div>
            )}
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = section === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setSection(item.key);
                      setMobileOpen(false);
                    }}
                    title={collapsed && !isMobile ? item.label : undefined}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-colors ${
                      active
                        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900 font-medium'
                        : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-900 hover:text-neutral-900 dark:hover:text-neutral-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    {(!collapsed || isMobile) && (
                      <span className="truncate flex-1 text-left">{lang === 'bn' ? item.labelBn : item.label}</span>
                    )}
                    {item.key === 'support' && supportUnread > 0 && (
                      <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                        {supportUnread}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="p-2.5 border-t border-neutral-200 dark:border-neutral-800 space-y-1 shrink-0">
        {(!collapsed || isMobile) && (
          <div className="px-2 py-1 text-[11px] font-mono text-neutral-500 truncate">
            {ADMIN_ROLE_LABELS[actorRole as keyof typeof ADMIN_ROLE_LABELS]?.en || actorRole}
            {isPrimarySuperAdmin ? ' · Primary' : ''}
          </div>
        )}
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-900"
        >
          <ArrowLeft className="w-4 h-4 shrink-0" />
          {(!collapsed || isMobile) && <span>Back to Site</span>}
        </button>
        {superAdminSession && (
          <button
            type="button"
            onClick={async () => {
              await signOutSuperAdmin();
              if (!isFirebaseAdmin) onNavigate('/');
            }}
            className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
          >
            <LogOut className="w-4 h-4 shrink-0" />
            {(!collapsed || isMobile) && <span>End OTP Session</span>}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-neutral-50 dark:bg-[#0b0b0b] text-neutral-900 dark:text-neutral-100">
      {/* Desktop Sidebar */}
      <aside className={`hidden lg:block shrink-0 sticky top-0 h-screen transition-all ${collapsed ? 'w-[68px]' : 'w-[240px]'}`}>
        {renderSidebarContent(false)}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-[260px] h-full">{renderSidebarContent(true)}</div>
          <div className="flex-1 bg-black/40" onClick={() => setMobileOpen(false)} />
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 sticky top-0 z-30 flex items-center justify-between gap-3 px-4 lg:px-6 bg-white/95 dark:bg-[#111111]/95 backdrop-blur border-b border-neutral-200 dark:border-neutral-800">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
              aria-label="Open menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-xs text-neutral-500 truncate">
              <span className="hidden sm:inline">Super Admin</span>
              <span className="hidden sm:inline">/</span>
              <span className="text-neutral-900 dark:text-neutral-100 font-medium truncate">
                {lang === 'bn' ? currentNav.labelBn : currentNav.label}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="p-2 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
              title="Refresh data"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => setLang(lang === 'bn' ? 'en' : 'bn')}
              className="px-2.5 py-1.5 text-xs font-mono font-medium rounded-lg border border-neutral-200 dark:border-neutral-800 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              {lang === 'bn' ? 'EN' : 'BN'}
            </button>
            <button
              type="button"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              className="p-2 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
              title="Toggle theme"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-[1440px] w-full mx-auto space-y-5">
          {/* Prompt to link Google Admin when authenticated solely via OTP */}
          {!isFirebaseAdmin && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5">
                <Activity className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-amber-900 dark:text-amber-200">
                    {lang === 'bn'
                      ? 'OTP সেশন সক্রিয় — লাইভ সার্ভার ডিরেক্টরি ডাটা লোড হচ্ছে'
                      : 'OTP Session Active — Live Server Directory Connected'}
                  </div>
                  <div className="text-amber-800/80 dark:text-amber-300/80 mt-0.5">
                    {lang === 'bn'
                      ? 'ব্যবহারকারী, ভেরিফাইড চ্যানেল মালিক, চ্যানেল স্ট্যাটাস, আপলোড, RBAC, সিকিউরিটি ও অডিট লগ এখনই দেখা ও নিয়ন্ত্রণ করা যাচ্ছে। সম্পূর্ণ Firestore ফিন্যান্স/কমেন্ট/ডিলিট এডিটের জন্য Google অ্যাডমিন অ্যাকাউন্ট লিংক করুন।'
                      : 'Registered users, verified channel owner status, channels, uploads, RBAC, backups, security, and audit logs are active. Link your verified Google Admin account for full Firestore finance/comment/delete editing.'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void signInGoogle()}
                className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-medium shrink-0 hover:bg-amber-700"
              >
                {lang === 'bn' ? 'Admin লিংক করুন' : 'Link Admin Account'}
              </button>
            </div>
          )}

          {!can(currentNav.resource, 'view') ? (
            <EmptyState
              title="Permission Restricted"
              description={`Your current role (${actorRole}) does not have view access to ${currentNav.label}.`}
            />
          ) : section === 'dashboard' ? (
            <AdminDashboardView
              lang={lang}
              overview={overview}
              health={health}
              users={mergedUsers}
              channels={mergedChannels}
              videos={mergedVideos}
              liveStreams={liveStreams}
              reports={reports}
              payouts={payouts}
              ads={ads}
              transactions={transactions}
              auditLogs={auditLogs}
              commissionPct={platformState?.monetization?.platformCommissionPct ?? settings.platformCommissionPct}
              firestoreConnected={isFirebaseAdmin}
              onJump={setSection}
            />
          ) : section === 'users' ? (
            <AdminUsersView
              {...commonProps}
              users={viewerUsers}
              channels={mergedChannels}
              videos={mergedVideos}
              reports={reports}
              maskedPhones={maskedPhones}
              onRefresh={() => void refreshAll()}
            />
          ) : section === 'channels' ? (
            <AdminChannelsView
              {...commonProps}
              channels={verifiedChannels}
              videos={mergedVideos}
              onRefresh={() => void refreshAll()}
            />
          ) : section === 'videos' ? (
            <AdminVideosView
              {...commonProps}
              videos={mergedVideos}
              reports={reports}
              users={mergedUsers}
              channels={mergedChannels}
              youtubeEmbedsEnabled={settings.youtubeEmbedsEnabled === true}
              onToggleYoutubeEmbeds={(next) => {
                void updateSettings({ youtubeEmbedsEnabled: next });
                if (adminToken || isFirebaseAdmin) {
                  void adminApi<{ state?: ServerPlatformState }>('/api/admin/platform-state', {
                    method: 'PATCH',
                    body: { controls: { youtubeEmbedsEnabled: next } },
                    token: adminToken || undefined,
                  })
                    .then((res) => {
                      if (res?.state) setPlatformState(res.state);
                    })
                    .catch(() => {});
                }
              }}
              currentUserUid={user?.uid}
              currentChannelName={myChannel?.name || user?.displayName || 'TWING BOX'}
              currentChannelHandle={myChannel?.handle || ''}
              currentChannelAvatar={myChannel?.avatarUrl || user?.photoURL || ''}
              onRefresh={() => void refreshAll()}
            />
          ) : section === 'shorts' ? (
            <AdminShortsView
              {...commonProps}
              videos={mergedVideos}
              reports={reports}
              onRefresh={() => void refreshAll()}
            />
          ) : section === 'live' ? (
            <AdminLiveView
              {...commonProps}
              streams={liveStreams}
              liveEnabled={settings.liveEnabled !== false}
              onToggleLiveEnabled={(next) => {
                void updateSettings({ liveEnabled: next });
                if (adminToken || isFirebaseAdmin) {
                  void adminApi<{ state?: ServerPlatformState }>('/api/admin/platform-state', {
                    method: 'PATCH',
                    body: { controls: { liveEnabled: next } },
                    token: adminToken || undefined,
                  })
                    .then((res) => {
                      if (res?.state) setPlatformState(res.state);
                    })
                    .catch(() => {});
                }
              }}
              onRefresh={() => void loadFirestoreData()}
            />
          ) : section === 'comments' ? (
            <AdminCommentsView {...commonProps} videos={mergedVideos} />
          ) : section === 'reports' ? (
            <AdminReportsCopyrightView
              {...commonProps}
              reports={reports}
              videos={mergedVideos}
              onRefresh={() => void loadFirestoreData()}
            />
          ) : section === 'monetization' ? (
            <AdminMonetizationView
              {...commonProps}
              platformState={platformState}
              apps={monetizationApps}
              channels={mergedChannels}
              onRefresh={() => void refreshAll()}
              onPlatformSaved={setPlatformState}
            />
          ) : section === 'ads' ? (
            <AdminAdsView
              {...commonProps}
              platformState={platformState}
              ads={ads}
              onRefresh={() => void loadFirestoreData()}
              onPlatformSaved={setPlatformState}
            />
          ) : section === 'finance' ? (
            <AdminFinanceView
              {...commonProps}
              payouts={payouts}
              transactions={transactions}
              commissionPct={platformState?.monetization?.platformCommissionPct ?? settings.platformCommissionPct}
              onRefresh={() => void loadFirestoreData()}
            />
          ) : section === 'notifications' ? (
            <AdminNotificationsView
              {...commonProps}
              users={mergedUsers}
              channels={mergedChannels}
              announcements={announcements}
              onRefresh={() => void refreshAll()}
            />
          ) : section === 'support' ? (
            <AdminSupportView
              {...commonProps}
              channels={mergedChannels}
              onSignInGoogleAdmin={() => void signInGoogle()}
            />
          ) : section === 'staff' ? (
            <AdminStaffView {...commonProps} />
          ) : section === 'storage' ? (
            <AdminStorageServerView
              {...commonProps}
              overview={overview}
              health={health}
              platformState={platformState}
              videos={mergedVideos}
              onRefresh={() => void refreshAll()}
              onPlatformSaved={setPlatformState}
            />
          ) : section === 'backups' ? (
            <AdminBackupsView
              {...commonProps}
              platformState={platformState}
              users={mergedUsers}
              channels={mergedChannels}
              videos={mergedVideos}
              reports={reports}
              onPlatformSaved={setPlatformState}
            />
          ) : section === 'settings' ? (
            <AdminSettingsControlsView
              {...commonProps}
              platformState={platformState}
              onPlatformSaved={setPlatformState}
              onSyncAppSettings={(patch) => void updateSettings(patch)}
            />
          ) : section === 'security' ? (
            <AdminSecurityAuditView
              {...commonProps}
              mode="security"
              auditLogs={auditLogs}
              onRefreshAudit={() => void loadAuditOnly()}
              onSessionRefreshed={updateSuperAdminSession}
            />
          ) : (
            <AdminSecurityAuditView
              {...commonProps}
              mode="audit"
              auditLogs={auditLogs}
              onRefreshAudit={() => void loadAuditOnly()}
            />
          )}
        </main>
      </div>
    </div>
  );
};
