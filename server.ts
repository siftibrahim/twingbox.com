import dotenv from 'dotenv';
dotenv.config();

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createAdminSubsystem } from './server-admin.ts';
import { createSocialSubsystem } from './server-social.ts';
import { createTrustSubsystem } from './server-trust.ts';
import { createR2Storage } from './server-r2.ts';
import { createSeoSubsystem } from './server-seo.ts';
import { attachLiveStreamingServer } from './server-live.ts';
import { createVideoOptimizer } from './server-video-optimize.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.basename(__dirname) === 'dist' ? path.resolve(__dirname, '..') : __dirname;

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Load Firebase projectId, databaseId & public Web API key from firebase-applet-config.json
let FIREBASE_PROJECT_ID = '';
let FIREBASE_DATABASE_ID = '(default)';
let FIREBASE_WEB_API_KEY = '';
try {
  const cfgPath = path.resolve(ROOT_DIR, 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    projectId?: string;
    firestoreDatabaseId?: string;
    apiKey?: string;
  };
  FIREBASE_PROJECT_ID = String(raw.projectId || '').trim();
  FIREBASE_DATABASE_ID = String(raw.firestoreDatabaseId || '(default)').trim() || '(default)';
  FIREBASE_WEB_API_KEY = String(raw.apiKey || '').trim();
} catch {
  FIREBASE_PROJECT_ID = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  FIREBASE_DATABASE_ID = String(process.env.FIREBASE_DATABASE_ID || '(default)').trim() || '(default)';
  FIREBASE_WEB_API_KEY = String(process.env.FIREBASE_WEB_API_KEY || '').trim();
}

const DEFAULT_ADMIN_EMAIL =
  String(process.env.SUPER_ADMIN_EMAIL || 'siftibrahim@gmail.com').trim().toLowerCase() ||
  'siftibrahim@gmail.com';

// BulkSMSBD & Super Admin configuration (API key & sender ID loaded strictly from server env)
function cleanEnvSecret(raw: string | undefined): string {
  const trimmed = String(raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getBulkSmsConfig() {
  const apiKey = cleanEnvSecret(process.env.BULKSMSBD_API_KEY);
  const senderId = cleanEnvSecret(process.env.BULKSMSBD_SENDER_ID);
  return {
    apiKey,
    senderId,
    configured: Boolean(apiKey && senderId),
  };
}

// Session signing key (per-boot random fallback kept strictly in server memory)
const SESSION_SIGNING_KEY =
  String(process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

function normalizeBdPhone(raw: string): string | null {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (/^01[3-9]\d{8}$/.test(digits)) return `88${digits}`;
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
  return null;
}

function formatBdPhoneLocal(normalized88: string): string {
  const digits = String(normalized88 || '').replace(/[^\d]/g, '');
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits.slice(2);
  return digits;
}

function maskPhone(normalized88: string): string {
  if (!normalized88 || normalized88.length < 6) return '****';
  return `${normalized88.slice(0, 5)}****${normalized88.slice(-3)}`;
}

const DEFAULT_SUPER_ADMIN_PHONE =
  normalizeBdPhone(String(process.env.SUPER_ADMIN_PHONE || '01306908115')) || '8801306908115';

// Optional external infrastructure detection (never leaks secret keys!)
const r2Storage = createR2Storage();
const R2_CONFIGURED = r2Storage.isConfigured();
const RTMP_CONFIGURED = Boolean(process.env.RTMP_INGEST_URL);
const ADSENSE_CONFIGURED = Boolean(process.env.ADSENSE_CLIENT_ID);

// Media storage directories (strictly confined under ./data/uploads)
const UPLOAD_ROOT = path.resolve(ROOT_DIR, 'data', 'uploads');
const DATA_ROOT = path.resolve(ROOT_DIR, 'data');
const VERIFIED_PHONES_PATH = path.resolve(DATA_ROOT, 'verified_phones.json');
const SUPER_ADMIN_IDENTITY_PATH = path.resolve(DATA_ROOT, 'super_admin_identity.json');
const MEDIA_DIRS = {
  video: path.resolve(UPLOAD_ROOT, 'videos'),
  thumbnail: path.resolve(UPLOAD_ROOT, 'thumbnails'),
  avatar: path.resolve(UPLOAD_ROOT, 'avatars'),
  banner: path.resolve(UPLOAD_ROOT, 'banners'),
  subtitle: path.resolve(UPLOAD_ROOT, 'subtitles'),
  postImage: path.resolve(UPLOAD_ROOT, 'posts'),
} as const;

type MediaKind = keyof typeof MEDIA_DIRS;
const VALID_KINDS = new Set<MediaKind>([
  'video',
  'thumbnail',
  'avatar',
  'banner',
  'subtitle',
  'postImage',
]);
const MANIFEST_PATH = path.resolve(UPLOAD_ROOT, 'manifest.json');

// Max upload sizes
const MAX_BYTES: Record<MediaKind, number> = {
  video: 100 * 1024 * 1024 * 1024, // 100 GB (supports full-length 4K/RAW movies via R2 Multipart)
  thumbnail: 8 * 1024 * 1024, // 8 MB
  avatar: 4 * 1024 * 1024, // 4 MB
  banner: 8 * 1024 * 1024, // 8 MB
  subtitle: 1 * 1024 * 1024, // 1 MB
  postImage: 8 * 1024 * 1024, // 8 MB
};

fs.mkdirSync(DATA_ROOT, { recursive: true });
for (const dir of Object.values(MEDIA_DIRS)) {
  fs.mkdirSync(dir, { recursive: true });
}

interface ManifestEntry {
  fileId: string;
  kind: MediaKind;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
  ownerUid: string;
  createdAt: string;
  storage?: 'local' | 'r2';
  objectKey?: string;
  publicUrl?: string;
}

interface PendingR2Upload {
  fileId: string;
  kind: MediaKind;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
  objectKey: string;
  ownerUid: string;
  createdAtMs: number;
}
const pendingR2Uploads = new Map<string, PendingR2Upload>();

interface PendingR2MultipartUpload extends PendingR2Upload {
  uploadId: string;
  partSize: number;
  partCount: number;
}
const pendingR2MultipartUploads = new Map<string, PendingR2MultipartUpload>();

type ManifestMap = Record<string, ManifestEntry>;

function loadManifest(): ManifestMap {
  try {
    if (!fs.existsSync(MANIFEST_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as ManifestMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

let manifest: ManifestMap = loadManifest();
const R2_MANIFEST_KEY = '_meta/manifest.json';
let r2ManifestSyncTimer: ReturnType<typeof setTimeout> | null = null;
const missingR2Cache = new Map<string, number>();

function scheduleR2ManifestSync(): void {
  if (!R2_CONFIGURED) return;
  if (r2ManifestSyncTimer) clearTimeout(r2ManifestSyncTimer);
  r2ManifestSyncTimer = setTimeout(() => {
    r2ManifestSyncTimer = null;
    void r2Storage.putJsonObject(R2_MANIFEST_KEY, manifest).catch(() => {});
  }, 1500);
}

function saveManifestAtomic(): void {
  const tmpPath = `${MANIFEST_PATH}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmpPath, MANIFEST_PATH);
  scheduleR2ManifestSync();
}

const videoOptimizer = createVideoOptimizer({
  r2Storage,
  mediaVideoDir: MEDIA_DIRS.video,
  getEntry: (fileId) => manifest[fileId],
  onPrimaryOptimized: (fileId, newSizeBytes) => {
    const entry = manifest[fileId];
    if (!entry) return;
    entry.sizeBytes = newSizeBytes;
    entry.mimeType = 'video/mp4';
    saveManifestAtomic();
  },
});

async function hydrateManifestFromR2(): Promise<void> {
  if (!R2_CONFIGURED) return;
  try {
    let changed = false;
    const remote = await r2Storage.getJsonObject<ManifestMap>(R2_MANIFEST_KEY);
    if (remote && typeof remote === 'object') {
      for (const [key, entry] of Object.entries(remote)) {
        if (!manifest[key] && entry && typeof entry === 'object' && entry.fileId && entry.objectKey) {
          manifest[key] = entry;
          changed = true;
        }
      }
    }
    const objects = await r2Storage.listAllMediaObjects();
    for (const obj of objects) {
      if (manifest[obj.fileId]) continue;
      const resolved = r2Storage.resolveMimeAndExt(obj.kind, '', `${obj.fileId}.${obj.ext}`);
      const publicUrl = r2Storage.getPublicUrl(obj.objectKey) || undefined;
      manifest[obj.fileId] = {
        fileId: obj.fileId,
        kind: obj.kind,
        ext: obj.ext,
        mimeType: resolved?.mimeType || (obj.kind === 'video' ? 'video/mp4' : 'application/octet-stream'),
        sizeBytes: obj.sizeBytes,
        originalName: `${obj.fileId}.${obj.ext}`,
        ownerUid: 'recovered',
        createdAt: obj.lastModified || new Date().toISOString(),
        storage: 'r2',
        objectKey: obj.objectKey,
        publicUrl,
      };
      changed = true;
    }
    if (changed) {
      const tmpPath = `${MANIFEST_PATH}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
      fs.renameSync(tmpPath, MANIFEST_PATH);
      scheduleR2ManifestSync();
      console.log(`[R2] Recovered ${Object.keys(manifest).length} media entries into manifest.`);
    }
  } catch (err) {
    console.warn('[R2] Manifest hydration skipped:', err instanceof Error ? err.message : err);
  }
}

// Verified creator phone numbers store (server-only file outside public/dist, never returned unmasked)
interface VerifiedPhoneRecord {
  uid: string;
  phoneHash: string;
  maskedPhone: string;
  verifiedAt: string;
  /** Server-only normalized BD phone (8801XXXXXXXXX) for sending mandatory login 2FA OTP */
  phone?: string;
  /** Server-only lowercase email for Phone+Password login lookup (never returned before OTP check) */
  email?: string;
  /** Stable SHA-256 hash of normalized lowercase email for duplicate prevention */
  emailHash?: string;
  /** True once the owner has confirmed a 6-digit SMS OTP for this phone */
  verified?: boolean;
}
type VerifiedPhoneMap = Record<string, VerifiedPhoneRecord>;

function loadVerifiedPhones(): VerifiedPhoneMap {
  try {
    if (!fs.existsSync(VERIFIED_PHONES_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(VERIFIED_PHONES_PATH, 'utf8')) as VerifiedPhoneMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

let verifiedPhones: VerifiedPhoneMap = loadVerifiedPhones();

function saveVerifiedPhonesAtomic(): void {
  const tmpPath = `${VERIFIED_PHONES_PATH}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(verifiedPhones, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, VERIFIED_PHONES_PATH);
}

// Persistent Super Admin identity store (phone & email managed from database/store via OTP verification)
interface SuperAdminIdentity {
  phone: string; // normalized 8801XXXXXXXXX
  email: string; // lowercase email
  updatedAt: string;
  updatedBy: string;
}

function saveSuperAdminIdentityAtomic(next: SuperAdminIdentity): void {
  const tmpPath = `${SUPER_ADMIN_IDENTITY_PATH}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, SUPER_ADMIN_IDENTITY_PATH);
}

function loadSuperAdminIdentity(): SuperAdminIdentity {
  try {
    if (fs.existsSync(SUPER_ADMIN_IDENTITY_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(SUPER_ADMIN_IDENTITY_PATH, 'utf8')) as Partial<SuperAdminIdentity>;
      const validPhone = normalizeBdPhone(String(parsed.phone || ''));
      const rawEmail = String(parsed.email || '').trim().toLowerCase();
      const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
      if (validPhone && validEmail) {
        return {
          phone: validPhone,
          email: validEmail,
          updatedAt: String(parsed.updatedAt || new Date().toISOString()),
          updatedBy: String(parsed.updatedBy || 'system-seed'),
        };
      }
    }
  } catch {
    // fall through to seed default identity
  }
  const seeded: SuperAdminIdentity = {
    phone: DEFAULT_SUPER_ADMIN_PHONE,
    email: DEFAULT_ADMIN_EMAIL,
    updatedAt: new Date().toISOString(),
    updatedBy: 'system-seed',
  };
  try {
    saveSuperAdminIdentityAtomic(seeded);
  } catch {
    // ignore write failure on read-only FS
  }
  return seeded;
}

let superAdminIdentity: SuperAdminIdentity = loadSuperAdminIdentity();
const getSuperAdminPhone = () => superAdminIdentity.phone;
const getSuperAdminEmail = () => superAdminIdentity.email;

function hashValue(val: string): string {
  return crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(val).digest('hex');
}

function hashPhoneStable(normalized88: string): string {
  return crypto.createHash('sha256').update(`clipsave-phone-v1:${normalized88}`).digest('hex');
}

function hashEmailStable(emailLower: string): string {
  return crypto.createHash('sha256').update(`clipsave-email-v1:${emailLower.trim().toLowerCase()}`).digest('hex');
}

function findAccountByPhone(normalized88: string): VerifiedPhoneRecord | null {
  const targetHash = hashPhoneStable(normalized88);
  for (const rec of Object.values(verifiedPhones)) {
    if (rec.phone === normalized88) return rec;
    if (rec.phoneHash === targetHash) return rec;
  }
  return null;
}

function findAccountByEmail(emailRaw: string): VerifiedPhoneRecord | null {
  const clean = String(emailRaw || '').trim().toLowerCase();
  if (!clean) return null;
  const targetHash = hashEmailStable(clean);
  for (const rec of Object.values(verifiedPhones)) {
    if (rec.email && rec.email.trim().toLowerCase() === clean) return rec;
    if (rec.emailHash && rec.emailHash === targetHash) return rec;
  }
  return null;
}

function timingSafeHexEqual(hexA: string, hexB: string): boolean {
  try {
    const a = Buffer.from(hexA, 'hex');
    const b = Buffer.from(hexB, 'hex');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// In-memory OTP store (HMAC-hashed OTPs only, 5-min TTL, max 5 attempts, 60s resend cooldown)
interface OtpEntry {
  key: string;
  otpHash: string;
  purpose: 'verify' | 'super_admin_login' | 'super_admin_identity_change';
  uid?: string;
  email?: string;
  phone: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}
const otpStore = new Map<string, OtpEntry>();

// In-memory pending 2-step Login OTP challenges (browser Firebase session is NOT created until OTP passes)
interface LoginChallenge {
  challengeId: string;
  uid: string;
  email: string;
  phone: string; // normalized 8801XXXXXXXXX or '' if needsPhoneBind
  maskedPhone: string;
  otpHash: string;
  needsPhoneBind: boolean;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}
const loginChallenges = new Map<string, LoginChallenge>();

const otpSendHistory = new Map<string, number[]>(); // phone -> timestamps in last 15m
const revokedAdminTokenJtis = new Set<string>();

function createSuperAdminToken(phone: string): { token: string; expiresAt: number; jti: string } {
  const jti = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const payload = Buffer.from(
    JSON.stringify({ role: 'super_admin', phoneMasked: maskPhone(phone), jti, exp: expiresAt }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payload)
    .digest('base64url');
  return { token: `sa.${payload}.${sig}`, expiresAt, jti };
}

function verifySuperAdminToken(
  authHeader?: string
): { jti: string; phoneMasked: string; expiresAt: number } | null {
  if (!authHeader || !authHeader.startsWith('Bearer sa.')) return null;
  const raw = authHeader.slice(7).trim();
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'sa') return null;
  const [, payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payloadB64)
    .digest('base64url');
  try {
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      role?: string;
      phoneMasked?: string;
      jti?: string;
      exp?: number;
    };
    if (payload.role !== 'super_admin' || !payload.jti || !payload.exp) return null;
    if (payload.exp <= Date.now()) return null;
    if (revokedAdminTokenJtis.has(payload.jti)) return null;
    return {
      jti: payload.jti,
      phoneMasked: String(payload.phoneMasked || maskPhone(getSuperAdminPhone())),
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
}

const BULKSMSBD_ERROR_HINTS: Record<number, string> = {
  1001: 'Invalid mobile number.',
  1002: 'Sender ID is incorrect or disabled on BulkSMSBD.',
  1003: 'Missing required SMS parameters (check API key, Sender ID, and message).',
  1005: 'BulkSMSBD internal server error. Please try again.',
  1006: 'Balance validity is not available on BulkSMSBD.',
  1007: 'Insufficient SMS balance in BulkSMSBD account.',
  1011: 'BulkSMSBD user ID not found.',
  1012: 'Masking SMS must be sent in Bengali.',
  1013: 'Sender ID has no valid gateway.',
  1014: 'Sender type name not found for this Sender ID.',
  1015: 'Sender ID has no valid gateway on BulkSMSBD.',
  1016: 'Sender type active price info not found.',
  1017: 'Sender type price info not found.',
  1018: 'BulkSMSBD account owner is disabled.',
  1019: 'BulkSMSBD sender price is disabled.',
  1020: 'BulkSMSBD parent account not found.',
  1021: 'BulkSMSBD parent active price not found.',
  1031: 'BulkSMSBD account is not verified.',
  1032: 'Server IP is not whitelisted in BulkSMSBD panel (disable IP whitelist or allow server IP).',
};

async function sendBulkSmsBd(
  normalizedPhone: string,
  message: string
): Promise<{ ok: boolean; error?: string; messageId?: string; responseCode?: number }> {
  const smsCfg = getBulkSmsConfig();
  if (!smsCfg.configured) {
    return {
      ok: false,
      error:
        'BulkSMSBD SMS gateway is not configured on the live server. Set BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in your deployment Secrets/Environment Variables.',
    };
  }
  const body = new URLSearchParams({
    api_key: smsCfg.apiKey,
    type: 'text',
    number: normalizedPhone,
    senderid: smsCfg.senderId,
    message,
  });
  const resp = await fetch('https://bulksmsbd.net/api/smsapi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(12_000),
  });
  const text = await resp.text();
  if (!resp.ok) {
    console.warn(`[BulkSMSBD] HTTP ${resp.status} for ${maskPhone(normalizedPhone)}`);
    return { ok: false, error: `SMS provider returned HTTP ${resp.status}.` };
  }
  try {
    const parsed = JSON.parse(text) as {
      response_code?: number | string;
      message_id?: number | string;
      success_message?: string;
      error_message?: string;
    };
    const code = Number(parsed.response_code);
    const messageId = parsed.message_id ? String(parsed.message_id) : undefined;
    // BulkSMSBD uses 202 for successfully submitted SMS
    if (code === 202) {
      console.info(
        `[BulkSMSBD] Accepted (code=202, msgId=${messageId || 'n/a'}) for ${maskPhone(normalizedPhone)}`
      );
      return { ok: true, messageId, responseCode: code };
    }
    const hint = Number.isFinite(code) ? BULKSMSBD_ERROR_HINTS[code] || '' : '';
    const errText = String(parsed.error_message || '').trim().slice(0, 140) || hint;
    console.warn(
      `[BulkSMSBD] Rejected (code=${Number.isFinite(code) ? code : 'unknown'}) for ${maskPhone(normalizedPhone)}: ${errText}`
    );
    return {
      ok: false,
      responseCode: Number.isFinite(code) ? code : undefined,
      error: errText
        ? `SMS gateway error (${Number.isFinite(code) ? code : 'ERR'}): ${errText}`
        : `SMS gateway rejected the request (code ${Number.isFinite(code) ? code : 'unknown'}).`,
    };
  } catch {
    const trimmed = text.trim();
    const isHtml = /<!doctype|<html/i.test(trimmed);
    // Only accept explicit short plain-text 202 confirmation (never match dates like 2026 or HTML pages)
    if (!isHtml && trimmed.length < 120 && /^202\b|\bsms submitted\b/i.test(trimmed)) {
      console.info(`[BulkSMSBD] Accepted (plain-text) for ${maskPhone(normalizedPhone)}`);
      return { ok: true, responseCode: 202 };
    }
    console.warn(
      `[BulkSMSBD] Unexpected non-JSON response (len=${trimmed.length}, html=${isHtml}) for ${maskPhone(normalizedPhone)}`
    );
    return { ok: false, error: 'Unexpected response from SMS gateway. Please verify your API key and Sender ID.' };
  }
}

// Per-IP sliding window rate limiter
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxPerMin: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'local';
    const key = `${ip}:${maxPerMin}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      next();
      return;
    }
    if (bucket.count >= maxPerMin) {
      res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }
    bucket.count += 1;
    next();
  };
}

// Cryptographic Firebase ID token verification using Google public x509 certs (no IAM needed)
const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  if (certCache && Date.now() < certCache.expiresAt) {
    return certCache.certs;
  }
  const resp = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) {
    throw new Error(`Unable to fetch signing certs (HTTP ${resp.status})`);
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cc = resp.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
  const ttlSec = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 600;
  certCache = { certs, expiresAt: Date.now() + ttlSec * 1000 };
  return certs;
}

interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  isAdmin: boolean;
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

async function verifyFirebaseIdToken(authHeader?: string): Promise<VerifiedUser> {
  if (!FIREBASE_PROJECT_ID) {
    throw new Error('Server Firebase project ID is not configured.');
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('Authentication required. Please sign in.');
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid authentication token.');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  };
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as typeof payload;
  } catch {
    throw new Error('Invalid authentication token.');
  }
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm.');
  }

  const certs = await getGooglePublicCerts();
  const cert = certs[header.kid];
  if (!cert) {
    throw new Error('Unknown signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const validSig = verifier.verify(cert, base64UrlDecode(sigB64));
  if (!validSig) {
    throw new Error('Invalid token signature.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw new Error('Token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
    throw new Error('Token issuer mismatch.');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error('Session expired. Please sign in again.');
  }
  if (payload.iat && payload.iat > nowSec + 120) {
    throw new Error('Token issued in the future.');
  }

  const email = String(payload.email || '').toLowerCase();
  const emailVerified = Boolean(payload.email_verified);
  return {
    uid: payload.sub,
    email,
    emailVerified,
    isAdmin: emailVerified && email === getSuperAdminEmail(),
  };
}

// Convert simple SRT timestamps (00:00:01,500) to WebVTT (00:00:01.500) so browsers render captions natively
function convertSrtToVtt(srt: string): string {
  const cleaned = srt.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (cleaned.startsWith('WEBVTT')) return cleaned;
  const converted = cleaned.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}\n`;
}

// Magic-byte sniffing so attackers cannot disguise scripts/HTML as videos or images
function detectFileType(
  kind: MediaKind,
  buf: Buffer,
  rawName = '',
  rawMime = ''
): { ext: string; mimeType: string } | null {
  if (kind === 'subtitle') {
    if (buf.length === 0) return null;
    const head = buf.toString('utf8', 0, Math.min(buf.length, 256)).trimStart();
    if (head.startsWith('WEBVTT') || /^\d+\s*\n\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(head)) {
      return { ext: 'vtt', mimeType: 'text/vtt; charset=utf-8' };
    }
    return null;
  }

  if (buf.length < 12) return null;

  if (kind === 'video') {
    // Reject obvious HTML/SVG/XML/script disguised payloads
    const asciiHead = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart().toLowerCase();
    if (
      asciiHead.startsWith('<!doctype') ||
      asciiHead.startsWith('<html') ||
      asciiHead.startsWith('<script') ||
      asciiHead.startsWith('<svg') ||
      asciiHead.startsWith('<?xml') ||
      asciiHead.startsWith('<?php')
    ) {
      return null;
    }

    // MKV / WebM (EBML header)
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      const lowerName = String(rawName || '').toLowerCase();
      if (lowerName.endsWith('.mkv') || String(rawMime).toLowerCase().includes('matroska')) {
        return { ext: 'mkv', mimeType: 'video/x-matroska' };
      }
      return { ext: 'webm', mimeType: 'video/webm' };
    }
    // MP4 / MOV / 3GP / M4V (ISO BMFF ftyp)
    if (buf.toString('ascii', 4, 8) === 'ftyp') {
      const brand = buf.toString('ascii', 8, 12).toLowerCase();
      if (brand === 'qt  ') return { ext: 'mov', mimeType: 'video/quicktime' };
      if (brand.startsWith('3gp')) return { ext: '3gp', mimeType: 'video/3gpp' };
      if (brand.startsWith('3g2')) return { ext: '3g2', mimeType: 'video/3gpp2' };
      if (brand.startsWith('m4v')) return { ext: 'm4v', mimeType: 'video/x-m4v' };
      return { ext: 'mp4', mimeType: 'video/mp4' };
    }
    // Ogg / OGV
    if (buf.toString('ascii', 0, 4) === 'OggS') {
      return { ext: 'ogv', mimeType: 'video/ogg' };
    }
    // AVI (RIFF....AVI )
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') {
      return { ext: 'avi', mimeType: 'video/x-msvideo' };
    }
    // FLV
    if (buf.toString('ascii', 0, 3) === 'FLV') {
      return { ext: 'flv', mimeType: 'video/x-flv' };
    }
    // WMV / ASF
    if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) {
      return { ext: 'wmv', mimeType: 'video/x-ms-wmv' };
    }
    // MPEG-PS / VOB
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && (buf[3] === 0xba || buf[3] === 0xb3)) {
      return { ext: 'mpeg', mimeType: 'video/mpeg' };
    }
    // MPEG-TS (.ts / .mts / .m2ts) sync byte
    if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) {
      const lowerName = String(rawName || '').toLowerCase();
      if (lowerName.endsWith('.ts') || lowerName.endsWith('.mts') || lowerName.endsWith('.m2ts')) {
        return { ext: 'ts', mimeType: 'video/mp2t' };
      }
    }
    // Safe fallback by declared video MIME or known video filename extension (supports rare codecs/containers)
    const fallback = r2Storage.resolveMimeAndExt('video', rawMime, rawName);
    if (fallback) {
      return fallback;
    }
    return null;
  }

  // Image kinds: thumbnail, avatar, banner, postImage
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

function isSafeFileId(id: string): boolean {
  return /^[a-zA-Z0-9_\-]{8,64}$/.test(id);
}

function sanitizeDownloadFilename(raw: string, ext: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_\-. ]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  const base = cleaned || 'twingbox_video';
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

function resolveConfinedPath(kind: MediaKind, fileName: string): string | null {
  const baseDir = MEDIA_DIRS[kind];
  const resolved = path.resolve(baseDir, path.basename(fileName));
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const defaultJsonParser = express.json({ limit: '1mb' });
  const kycJsonParser = express.json({ limit: '10mb' });
  app.use((req, res, next) => {
    if (req.path.startsWith('/__/')) {
      return next();
    }
    if (req.path === '/api/channel-applications' && req.method === 'POST') {
      return kycJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
  });

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    if (IS_PROD) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'twingbox-platform',
      projectId: FIREBASE_PROJECT_ID || null,
      infrastructure: {
        storageMode: R2_CONFIGURED ? 'r2-configured' : 'local-disk',
        r2Configured: R2_CONFIGURED,
        rtmpConfigured: RTMP_CONFIGURED,
        adsenseConfigured: ADSENSE_CONFIGURED,
        bulksmsConfigured: getBulkSmsConfig().configured,
        youtubeApiConfigured: Boolean(String(process.env.YOUTUBE_API_KEY || '').trim()),
      },
    });
  });

  app.get('/api/sms/status', (_req, res) => {
    res.json({
      configured: getBulkSmsConfig().configured,
      superAdminMaskedPhone: maskPhone(getSuperAdminPhone()),
    });
  });

  app.get('/api/youtube/oembed', rateLimit(60), async (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid YouTube video ID' });
      return;
    }
    const thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const oembedRes = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`,
        { signal: controller.signal }
      );
      clearTimeout(timer);
      if (!oembedRes.ok) {
        res.json({ ok: true, id, title: '', authorName: '', thumbnailUrl: thumb });
        return;
      }
      const data = (await oembedRes.json()) as {
        title?: unknown;
        author_name?: unknown;
        thumbnail_url?: unknown;
      };
      res.json({
        ok: true,
        id,
        title: String(data.title || '').slice(0, 140),
        authorName: String(data.author_name || '').slice(0, 80),
        thumbnailUrl: String(data.thumbnail_url || thumb).slice(0, 500),
      });
    } catch {
      res.json({ ok: true, id, title: '', authorName: '', thumbnailUrl: thumb });
    }
  });

  // Server-only YouTube Data API v3 proxy (never leaks YOUTUBE_API_KEY, respects admin master switch, caches to protect quota)
  const YT_CATEGORY_MAP: Record<string, string> = {
    entertainment: '24',
    music: '10',
    education: '27',
    tutorials: '26',
    gaming: '20',
    vlog: '22',
    technology: '28',
    sports: '17',
    news: '25',
    movies: '1',
  };
  const YT_CAT_ID_TO_SLUG = new Map<string, string>(
    Object.entries(YT_CATEGORY_MAP).map(([slug, catId]) => [catId, slug])
  );
  interface CachedYtResponse<T> {
    data: T;
    expiresAt: number;
  }
  const ytSearchCache = new Map<string, CachedYtResponse<Record<string, unknown>>>();
  const ytVideoCache = new Map<string, CachedYtResponse<Record<string, unknown>>>();

  const getYouTubeApiKey = (): string => String(process.env.YOUTUBE_API_KEY || '').trim();
  const isYoutubeApiEnabledServer = (): boolean =>
    adminSub.getPlatformState().controls.youtubeEmbedsEnabled === true;

  const parseIsoDurationToSec = (iso: unknown): number => {
    const s = String(iso || '');
    const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(s);
    if (!m) return 0;
    const h = Number(m[1] || 0);
    const min = Number(m[2] || 0);
    const sec = Number(m[3] || 0);
    const total = h * 3600 + min * 60 + sec;
    return Number.isFinite(total) && total >= 0 ? Math.min(86400, total) : 0;
  };

  const pickYtThumb = (thumbs?: Record<string, { url?: string }>): string => {
    const candidate =
      thumbs?.maxres?.url ||
      thumbs?.high?.url ||
      thumbs?.medium?.url ||
      thumbs?.default?.url ||
      '';
    if (typeof candidate === 'string' && /^https:\/\/i\d*\.ytimg\.com\//i.test(candidate)) {
      return candidate.slice(0, 500);
    }
    return '';
  };

  const pruneYtCache = <T,>(cache: Map<string, CachedYtResponse<T>>, maxSize: number) => {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (v.expiresAt <= now) cache.delete(k);
    }
    while (cache.size > maxSize) {
      const oldest = cache.keys().next().value;
      if (!oldest) break;
      cache.delete(oldest);
    }
  };

  app.get('/api/youtube/status', rateLimit(60), (_req, res) => {
    res.json({
      ok: true,
      configured: Boolean(getYouTubeApiKey()),
      enabled: isYoutubeApiEnabledServer(),
    });
  });

  app.get('/api/youtube/search', rateLimit(40), async (req, res) => {
    const apiKey = getYouTubeApiKey();
    const enabled = isYoutubeApiEnabledServer();
    if (!enabled) {
      res.json({ ok: true, configured: Boolean(apiKey), enabled: false, videos: [] });
      return;
    }
    if (!apiKey) {
      res.json({ ok: true, configured: false, enabled: true, videos: [] });
      return;
    }

    const q = String(req.query.q || '').trim().slice(0, 100);
    const rawCat = String(req.query.category || '').trim().toLowerCase();
    const categorySlug = YT_CATEGORY_MAP[rawCat] ? rawCat : '';
    const ytCategoryId = categorySlug ? YT_CATEGORY_MAP[categorySlug] : '';
    const rawMax = Number(req.query.maxResults);
    const maxResults = Number.isFinite(rawMax) ? Math.max(1, Math.min(24, Math.floor(rawMax))) : 12;
    const rawPageToken = String(req.query.pageToken || '').trim();
    const pageToken = /^[a-zA-Z0-9_-]{1,32}$/.test(rawPageToken) ? rawPageToken : '';
    const rawOrder = String(req.query.order || 'relevance').trim();
    const order = ['relevance', 'viewCount', 'date'].includes(rawOrder) ? rawOrder : 'relevance';
    const rawDur = String(req.query.videoDuration || 'any').trim();
    const videoDuration = ['any', 'short', 'medium', 'long'].includes(rawDur) ? rawDur : 'any';
    const rawRegion = String(req.query.regionCode || 'BD').trim().toUpperCase();
    const regionCode = /^[A-Z]{2}$/.test(rawRegion) ? rawRegion : 'BD';
    const isShortFlag = req.query.isShort === '1' || req.query.isShort === 'true';

    const cacheKey = JSON.stringify({
      q: q.toLowerCase(),
      ytCategoryId,
      maxResults,
      pageToken,
      order,
      videoDuration,
      regionCode,
      isShortFlag,
    });
    const cached = ytSearchCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    try {
      let nextPageToken = '';
      let videoIds: string[] = [];
      let rawItems: Array<{
        id?: string | { videoId?: string };
        snippet?: {
          title?: string;
          description?: string;
          channelId?: string;
          channelTitle?: string;
          categoryId?: string;
          publishedAt?: string;
          tags?: string[];
          thumbnails?: Record<string, { url?: string }>;
        };
        contentDetails?: { duration?: string };
        statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
      }> = [];

      if (!q) {
        // Use ultra-cheap videos.list chart=mostPopular (1 quota unit instead of 100!)
        const params = new URLSearchParams({
          part: 'snippet,contentDetails,statistics',
          chart: 'mostPopular',
          regionCode,
          maxResults: String(maxResults),
          key: apiKey,
        });
        if (ytCategoryId) params.set('videoCategoryId', ytCategoryId);
        if (pageToken) params.set('pageToken', pageToken);
        const resp = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params.toString()}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          res.json({ ok: false, configured: true, enabled: true, videos: [], error: resp.status === 403 ? 'quota_or_key_restricted' : `upstream_${resp.status}` });
          return;
        }
        const json = (await resp.json()) as {
          nextPageToken?: string;
          items?: typeof rawItems;
        };
        nextPageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
        rawItems = Array.isArray(json.items) ? json.items : [];
      } else {
        const searchParams = new URLSearchParams({
          part: 'snippet',
          type: 'video',
          videoEmbeddable: 'true',
          safeSearch: 'moderate',
          maxResults: String(maxResults),
          order,
          q,
          regionCode,
          key: apiKey,
        });
        if (ytCategoryId) searchParams.set('videoCategoryId', ytCategoryId);
        if (videoDuration !== 'any') searchParams.set('videoDuration', videoDuration);
        if (isShortFlag && videoDuration === 'any') searchParams.set('videoDuration', 'short');
        if (pageToken) searchParams.set('pageToken', pageToken);

        const sResp = await fetch(`https://www.googleapis.com/youtube/v3/search?${searchParams.toString()}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!sResp.ok) {
          res.json({ ok: false, configured: true, enabled: true, videos: [], error: sResp.status === 403 ? 'quota_or_key_restricted' : `upstream_${sResp.status}` });
          return;
        }
        const sJson = (await sResp.json()) as {
          nextPageToken?: string;
          items?: Array<{ id?: { videoId?: string } }>;
        };
        nextPageToken = typeof sJson.nextPageToken === 'string' ? sJson.nextPageToken : '';
        videoIds = (Array.isArray(sJson.items) ? sJson.items : [])
          .map((it) => String(it?.id?.videoId || '').trim())
          .filter((id) => /^[a-zA-Z0-9_-]{11}$/.test(id));

        if (videoIds.length > 0) {
          const vParams = new URLSearchParams({
            part: 'snippet,contentDetails,statistics',
            id: videoIds.join(','),
            key: apiKey,
          });
          const vResp = await fetch(`https://www.googleapis.com/youtube/v3/videos?${vParams.toString()}`, {
            signal: AbortSignal.timeout(8000),
          });
          if (vResp.ok) {
            const vJson = (await vResp.json()) as { items?: typeof rawItems };
            rawItems = Array.isArray(vJson.items) ? vJson.items : [];
          }
        }
      }

      const videos = rawItems
        .map((item) => {
          const id = typeof item.id === 'string' ? item.id : String(item.id?.videoId || '');
          if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
          const sn = item.snippet || {};
          const st = item.statistics || {};
          const durationSec = parseIsoDurationToSec(item.contentDetails?.duration);
          const publishedMs = sn.publishedAt ? Date.parse(sn.publishedAt) : Date.now();
          const mappedCat = categorySlug || YT_CAT_ID_TO_SLUG.get(String(sn.categoryId || '')) || 'entertainment';
          return {
            id,
            title: String(sn.title || '').trim().slice(0, 140),
            description: String(sn.description || '').trim().slice(0, 3000),
            channelId: String(sn.channelId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64),
            channelName: String(sn.channelTitle || 'TWING BOX').trim().slice(0, 80),
            thumbnailUrl: pickYtThumb(sn.thumbnails) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            category: mappedCat,
            tags: Array.isArray(sn.tags)
              ? sn.tags.map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 8)
              : [],
            durationSec,
            views: Math.max(0, Math.floor(Number(st.viewCount || 0) || 0)),
            likesCount: Math.max(0, Math.floor(Number(st.likeCount || 0) || 0)),
            commentsCount: Math.max(0, Math.floor(Number(st.commentCount || 0) || 0)),
            isShort: isShortFlag || (durationSec > 0 && durationSec <= 60),
            createdAtMs: Number.isFinite(publishedMs) && publishedMs > 0 ? publishedMs : Date.now(),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x && x.title));

      const payload: Record<string, unknown> = {
        ok: true,
        configured: true,
        enabled: true,
        videos,
        ...(nextPageToken ? { nextPageToken } : {}),
      };
      pruneYtCache(ytSearchCache, 250);
      ytSearchCache.set(cacheKey, { data: payload, expiresAt: Date.now() + 10 * 60_000 });
      res.json(payload);
    } catch {
      res.json({ ok: false, configured: true, enabled: true, videos: [], error: 'network_error' });
    }
  });

  app.get('/api/youtube/video', rateLimit(60), async (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid video ID' });
      return;
    }
    const apiKey = getYouTubeApiKey();
    const enabled = isYoutubeApiEnabledServer();
    if (!enabled) {
      res.json({ ok: false, configured: Boolean(apiKey), enabled: false });
      return;
    }

    const cached = ytVideoCache.get(id);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    if (apiKey) {
      try {
        const params = new URLSearchParams({
          part: 'snippet,contentDetails,statistics',
          id,
          key: apiKey,
        });
        const resp = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params.toString()}`, {
          signal: AbortSignal.timeout(7000),
        });
        if (resp.ok) {
          const json = (await resp.json()) as {
            items?: Array<{
              id?: string;
              snippet?: {
                title?: string;
                description?: string;
                channelId?: string;
                channelTitle?: string;
                categoryId?: string;
                publishedAt?: string;
                tags?: string[];
                thumbnails?: Record<string, { url?: string }>;
              };
              contentDetails?: { duration?: string };
              statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
            }>;
          };
          const item = Array.isArray(json.items) ? json.items[0] : null;
          if (item) {
            const sn = item.snippet || {};
            const st = item.statistics || {};
            const durationSec = parseIsoDurationToSec(item.contentDetails?.duration);
            const publishedMs = sn.publishedAt ? Date.parse(sn.publishedAt) : Date.now();
            const payload: Record<string, unknown> = {
              ok: true,
              configured: true,
              enabled: true,
              video: {
                id,
                title: String(sn.title || '').trim().slice(0, 140),
                description: String(sn.description || '').trim().slice(0, 3000),
                channelId: String(sn.channelId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64),
                channelName: String(sn.channelTitle || 'TWING BOX').trim().slice(0, 80),
                thumbnailUrl: pickYtThumb(sn.thumbnails) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
                category: YT_CAT_ID_TO_SLUG.get(String(sn.categoryId || '')) || 'entertainment',
                tags: Array.isArray(sn.tags)
                  ? sn.tags.map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 8)
                  : [],
                durationSec,
                views: Math.max(0, Math.floor(Number(st.viewCount || 0) || 0)),
                likesCount: Math.max(0, Math.floor(Number(st.likeCount || 0) || 0)),
                commentsCount: Math.max(0, Math.floor(Number(st.commentCount || 0) || 0)),
                isShort: durationSec > 0 && durationSec <= 60,
                createdAtMs: Number.isFinite(publishedMs) && publishedMs > 0 ? publishedMs : Date.now(),
              },
            };
            pruneYtCache(ytVideoCache, 400);
            ytVideoCache.set(id, { data: payload, expiresAt: Date.now() + 30 * 60_000 });
            res.json(payload);
            return;
          }
        }
      } catch {
        // Fall through to oEmbed fallback
      }
    }

    // Fallback to free oEmbed metadata if YOUTUBE_API_KEY is unset or quota exceeded
    const thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    try {
      const oembedRes = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (oembedRes.ok) {
        const d = (await oembedRes.json()) as {
          title?: unknown;
          author_name?: unknown;
          thumbnail_url?: unknown;
        };
        res.json({
          ok: true,
          configured: Boolean(apiKey),
          enabled: true,
          video: {
            id,
            title: String(d.title || `Video ${id}`).trim().slice(0, 140),
            description: '',
            channelId: '',
            channelName: String(d.author_name || 'TWING BOX').trim().slice(0, 80),
            thumbnailUrl: String(d.thumbnail_url || thumb).slice(0, 500),
            category: 'entertainment',
            tags: [],
            durationSec: 0,
            views: 0,
            likesCount: 0,
            commentsCount: 0,
            isShort: false,
            createdAtMs: Date.now(),
          },
        });
        return;
      }
    } catch {
      // ignore
    }
    res.json({ ok: false, configured: Boolean(apiKey), enabled: true });
  });

  const buildStorageStats = () => {
    const entries = Object.values(manifest);
    let totalBytes = 0;
    let videoBytes = 0;
    let videoCount = 0;
    let imageCount = 0;
    let subtitleCount = 0;
    for (const e of entries) {
      totalBytes += e.sizeBytes;
      if (e.kind === 'video') {
        videoCount += 1;
        videoBytes += e.sizeBytes;
      } else if (e.kind === 'subtitle') {
        subtitleCount += 1;
      } else {
        imageCount += 1;
      }
    }
    return {
      totalFiles: entries.length,
      videoCount,
      imageCount,
      subtitleCount,
      totalBytes,
      videoBytes,
      maxVideoBytes: MAX_BYTES.video,
      maxImageBytes: MAX_BYTES.thumbnail,
      storageMode: R2_CONFIGURED ? 'r2-configured' : 'local-disk',
      r2Configured: R2_CONFIGURED,
      r2PublicUrlConfigured: r2Storage.hasPublicBaseUrl(),
      rtmpConfigured: RTMP_CONFIGURED,
      adsenseConfigured: ADSENSE_CONFIGURED,
      bulksmsConfigured: getBulkSmsConfig().configured,
    };
  };

  const adminSub = createAdminSubsystem({
    dataRoot: DATA_ROOT,
    primaryAdminEmail: getSuperAdminEmail(),
    superAdminMaskedPhone: maskPhone(getSuperAdminPhone()),
    getStorageStats: buildStorageStats,
    getVerifiedPhonesMap: () => verifiedPhones,
    verifySuperAdminToken,
    verifyFirebaseIdToken,
    revokeAdminJti: (jti) => {
      revokedAdminTokenJtis.add(jti);
    },
    rateLimit,
    manifestPath: MANIFEST_PATH,
    verifiedPhonesPath: VERIFIED_PHONES_PATH,
  });
  adminSub.registerRoutes(app);

  const socialSub = createSocialSubsystem({
    dataRoot: DATA_ROOT,
    verifyFirebaseIdToken,
    verifySuperAdminToken,
    rateLimit,
    getVideoOwnerUid: adminSub.getVideoOwnerUid,
    canUserComment: (uid, isAdmin) => {
      if (isAdmin) return { ok: true };
      const controls = adminSub.getPlatformState().controls;
      if (controls.emergencyLockdown || controls.temporaryShutdown) {
        return { ok: false, error: 'Platform actions are temporarily locked.' };
      }
      if (!controls.commentsEnabled) {
        return { ok: false, error: 'Comments are currently disabled by the administrator.' };
      }
      const u = adminSub.getUserRecord(uid);
      const ch = adminSub.getChannelRecord(uid);
      if (u?.banned || u?.suspended || ch?.suspended) {
        return { ok: false, error: 'Your account is restricted from commenting.' };
      }
      if (u?.commentsDisabled || ch?.commentsDisabled) {
        return { ok: false, error: 'Commenting is disabled for your account.' };
      }
      return { ok: true };
    },
    appendAudit: adminSub.appendAudit,
  });
  socialSub.registerRoutes(app);

  const trustSub = createTrustSubsystem({
    dataRoot: DATA_ROOT,
    verifyFirebaseIdToken,
    verifySuperAdminToken,
    rateLimit,
    appendAudit: adminSub.appendAudit,
  });
  trustSub.registerRoutes(app);

  app.get('/api/storage/stats', (_req, res) => {
    res.json(buildStorageStats());
  });

  // Securely migrate verified phone ownership from a legacy Firebase UID when the user
  // proves ownership of the EXACT same email address (user.emailVerified === true).
  const migrateVerifiedPhoneIfSameVerifiedEmail = (user: VerifiedUser): VerifiedPhoneRecord | undefined => {
    if (verifiedPhones[user.uid]) return verifiedPhones[user.uid];
    if (!user.emailVerified || !user.email) return undefined;
    const cleanEmail = user.email.trim().toLowerCase();
    const legacy = findAccountByEmail(cleanEmail);
    if (!legacy || legacy.uid === user.uid || !legacy.email) return undefined;
    if (legacy.email.trim().toLowerCase() !== cleanEmail) return undefined;
    if (legacy.verified === false) return undefined;

    const migrated: VerifiedPhoneRecord = {
      ...legacy,
      uid: user.uid,
      email: cleanEmail,
      emailHash: hashEmailStable(cleanEmail),
    };
    verifiedPhones[user.uid] = migrated;
    delete verifiedPhones[legacy.uid];
    saveVerifiedPhonesAtomic();
    adminSub.upsertDirectoryFromPhone({
      uid: user.uid,
      phone: migrated.phone,
      maskedPhone: migrated.maskedPhone,
      email: cleanEmail,
      verified: true,
      verifiedAt: migrated.verifiedAt,
      emailVerified: true,
    });
    return migrated;
  };

  // Check current authenticated user's verified mobile number status
  app.get('/api/auth/phone-status', rateLimit(60), async (req, res) => {
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }
    const rec = migrateVerifiedPhoneIfSameVerifiedEmail(user) || verifiedPhones[user.uid];
    const isVerified = Boolean(rec && rec.verified !== false);
    res.json({
      phoneVerified: isVerified,
      maskedPhone: rec?.maskedPhone || null,
    });
  });

  // Pre-check uniqueness before creating a Firebase Auth account (1 mobile number & 1 email = 1 account)
  app.post('/api/auth/register/check-availability', rateLimit(25), (req, res) => {
    const body = (req.body || {}) as { phone?: string; email?: string };
    const normalizedPhone = normalizeBdPhone(String(body.phone || ''));
    const cleanEmail = String(body.email || '').trim().toLowerCase();

    if (!normalizedPhone) {
      res.status(400).json({ ok: false, field: 'phone', error: 'Please enter a valid Bangladesh mobile number (01XXXXXXXXX).' });
      return;
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({ ok: false, field: 'email', error: 'Please enter a valid email address.' });
      return;
    }

    if (normalizedPhone === getSuperAdminPhone() || findAccountByPhone(normalizedPhone)) {
      res.status(409).json({
        ok: false,
        field: 'phone',
        error: 'This mobile number is already linked to another account. One mobile number can only create one account.',
      });
      return;
    }
    if (findAccountByEmail(cleanEmail)) {
      res.status(409).json({
        ok: false,
        field: 'email',
        error: 'This email address is already linked to another account. One email can only create one account.',
      });
      return;
    }
    res.json({ ok: true });
  });

  // Bind a mobile number during registration & keep server-only phone->email mapping for login OTP
  app.post('/api/auth/register/bind-phone', rateLimit(20), async (req, res) => {
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }
    const body = (req.body || {}) as { phone?: string; channelName?: string; channelHandle?: string };
    const normalizedPhone = normalizeBdPhone(String(body.phone || ''));
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Please enter a valid Bangladesh mobile number (01XXXXXXXXX).' });
      return;
    }

    const currentUserRec = migrateVerifiedPhoneIfSameVerifiedEmail(user) || verifiedPhones[user.uid];
    if (currentUserRec?.verified && currentUserRec.phone && currentUserRec.phone !== normalizedPhone) {
      res.status(409).json({ error: 'This account already has a verified mobile number linked.' });
      return;
    }

    const existingOwner = findAccountByPhone(normalizedPhone);
    if (normalizedPhone === getSuperAdminPhone() || (existingOwner && existingOwner.uid !== user.uid)) {
      res.status(409).json({ error: 'This mobile number is already linked to another account. One mobile number can only create one account.' });
      return;
    }

    const cleanEmail = String(user.email || '').trim().toLowerCase();
    if (cleanEmail) {
      const existingEmailOwner = findAccountByEmail(cleanEmail);
      if (existingEmailOwner && existingEmailOwner.uid !== user.uid) {
        res.status(409).json({ error: 'This email address is already linked to another account. One email can only create one account.' });
        return;
      }
    }

    const maskedPhone = maskPhone(normalizedPhone);
    const channelName = String(body.channelName || '').trim().slice(0, 80) || undefined;
    const channelHandle = String(body.channelHandle || '').trim().slice(0, 40) || undefined;
    const bindRec = {
      uid: user.uid,
      phoneHash: hashPhoneStable(normalizedPhone),
      maskedPhone,
      phone: normalizedPhone,
      email: cleanEmail || undefined,
      emailHash: cleanEmail ? hashEmailStable(cleanEmail) : undefined,
      verified: false,
      verifiedAt: new Date().toISOString(),
    };
    verifiedPhones[user.uid] = bindRec;
    saveVerifiedPhonesAtomic();
    adminSub.upsertDirectoryFromPhone({
      uid: user.uid,
      maskedPhone,
      email: user.email || undefined,
      verified: false,
      verifiedAt: bindRec.verifiedAt,
      emailVerified: user.emailVerified,
      channelName,
      channelHandle,
    });

    // Optionally send the initial 6-digit verification OTP right away (with cooldown & 15-min SMS cap)
    let otpSent = false;
    let otpWarning: string | undefined;
    if (getBulkSmsConfig().configured) {
      const now = Date.now();
      const key = `verify:${user.uid}:${normalizedPhone}`;
      const existingOtp = otpStore.get(key);
      const recentSends = (otpSendHistory.get(normalizedPhone) || []).filter((t) => now - t < 15 * 60_000);
      if (existingOtp && now - existingOtp.lastSentAt < 60_000) {
        otpWarning = `Please wait ${Math.ceil((60_000 - (now - existingOtp.lastSentAt)) / 1000)}s before requesting another OTP.`;
      } else if (recentSends.length >= 5) {
        otpWarning = 'OTP limit reached for this number. Please try again in 15 minutes.';
      } else {
        const otpCode = String(crypto.randomInt(100000, 1000000));
        try {
          const smsRes = await sendBulkSmsBd(normalizedPhone, `Your TWING BOX OTP is ${otpCode}`);
          if (smsRes.ok) {
            otpStore.set(key, {
              key,
              otpHash: hashValue(`${key}:${otpCode}`),
              purpose: 'verify',
              uid: user.uid,
              email: user.email || undefined,
              phone: normalizedPhone,
              expiresAt: now + 5 * 60_000,
              attempts: 0,
              lastSentAt: now,
            });
            otpSendHistory.set(normalizedPhone, [...recentSends, now]);
            otpSent = true;
          } else {
            otpWarning = smsRes.error;
          }
        } catch {
          otpWarning = 'Could not reach SMS gateway right now.';
        }
      }
    }

    res.json({ ok: true, maskedPhone, otpSent, ...(otpWarning ? { otpWarning } : {}) });
  });

  // Step 1 of unified login:
  // - If identifier matches SUPER_ADMIN_PHONE (checked server-side), automatically send Super Admin OTP (no password needed).
  // - Otherwise verify (Mobile OR Email) + Password server-side, then send mandatory 6-digit SMS OTP.
  app.post('/api/auth/login/start', rateLimit(20), async (req, res) => {
    const body = (req.body || {}) as { identifier?: string; password?: string };
    const rawId = String(body.identifier || '').trim();
    const password = String(body.password || '');

    if (!rawId) {
      res.status(400).json({ error: 'Please enter your mobile number or email.' });
      return;
    }

    const asPhone = rawId.includes('@') ? null : normalizeBdPhone(rawId);

    // Server-side automatic Super Admin phone detection (no phone number exposed to client)
    if (asPhone && asPhone === getSuperAdminPhone()) {
      const now = Date.now();
      const key = 'super_admin';
      const existing = otpStore.get(key);
      if (existing && now - existing.lastSentAt < 60_000) {
        const waitSec = Math.ceil((60_000 - (now - existing.lastSentAt)) / 1000);
        res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
        return;
      }
      const recentSends = (otpSendHistory.get(asPhone) || []).filter((t) => now - t < 15 * 60_000);
      if (recentSends.length >= 5) {
        res.status(429).json({ error: 'OTP limit reached for this number. Please try again in 15 minutes.' });
        return;
      }
      if (!getBulkSmsConfig().configured) {
        res.status(503).json({
          error:
            'BulkSMSBD SMS gateway is not configured on the server. Add BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in Settings -> Secrets.',
        });
        return;
      }

      const otpCode = String(crypto.randomInt(100000, 1000000));
      try {
        const smsRes = await sendBulkSmsBd(asPhone, `Your TWING BOX OTP is ${otpCode}`);
        if (!smsRes.ok) {
          res.status(502).json({ error: smsRes.error || 'Failed to send SMS OTP.' });
          return;
        }
      } catch {
        res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
        return;
      }

      otpStore.set(key, {
        key,
        otpHash: hashValue(`${key}:${otpCode}`),
        purpose: 'super_admin_login',
        phone: asPhone,
        expiresAt: now + 5 * 60_000,
        attempts: 0,
        lastSentAt: now,
      });
      otpSendHistory.set(asPhone, [...recentSends, now]);

      res.json({
        ok: true,
        mode: 'super_admin_otp',
        requiresOtp: true,
        maskedPhone: maskPhone(asPhone),
        expiresInSec: 300,
      });
      return;
    }

    if (!password) {
      res.status(400).json({ error: 'Please enter your mobile number or email and password.' });
      return;
    }
    if (!FIREBASE_WEB_API_KEY) {
      res.status(503).json({ error: 'Authentication service is not configured on the server.' });
      return;
    }

    let resolvedEmail = '';
    let matchedPhoneRec: VerifiedPhoneRecord | null = null;

    if (asPhone) {
      matchedPhoneRec = findAccountByPhone(asPhone);
      if (!matchedPhoneRec || !matchedPhoneRec.email) {
        // Generic error to prevent account enumeration
        res.status(401).json({ error: 'Invalid mobile number/email or password.' });
        return;
      }
      resolvedEmail = matchedPhoneRec.email;
    } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawId)) {
      resolvedEmail = rawId.toLowerCase();
    } else {
      res.status(400).json({ error: 'Enter a valid Bangladesh mobile number (01XXXXXXXXX) or email address.' });
      return;
    }

    // Verify password against Firebase Auth REST API without creating a browser session yet
    let fbUid = '';
    let fbEmail = resolvedEmail;
    try {
      const fbResp = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: resolvedEmail, password, returnSecureToken: false }),
          signal: AbortSignal.timeout(10_000),
        }
      );
      const fbData = (await fbResp.json().catch(() => ({}))) as {
        localId?: string;
        email?: string;
        error?: { message?: string };
      };
      if (!fbResp.ok || !fbData.localId) {
        const code = String(fbData.error?.message || '');
        if (code.includes('OPERATION_NOT_ALLOWED')) {
          res.status(503).json({
            error: 'Email/Password sign-in is not yet enabled in Firebase Console.',
          });
          return;
        }
        if (code.includes('TOO_MANY_ATTEMPTS')) {
          res.status(429).json({
            error: 'Too many failed login attempts. Please wait a few minutes.',
          });
          return;
        }
        adminSub.recordFailedLogin(
          rawId,
          (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local',
          'Invalid credentials on login/start'
        );
        res.status(401).json({ error: 'Invalid mobile number/email or password.' });
        return;
      }
      fbUid = String(fbData.localId);
      fbEmail = String(fbData.email || resolvedEmail).toLowerCase();
    } catch {
      res.status(502).json({ error: 'Could not verify credentials right now. Please try again.' });
      return;
    }

    const bound = verifiedPhones[fbUid] || matchedPhoneRec;
    const boundPhone = bound?.phone || asPhone || '';
    const challengeId = crypto.randomUUID();
    const now = Date.now();

    if (!boundPhone) {
      // Legacy account without a mobile number yet — still requires mobile OTP before entering account
      loginChallenges.set(challengeId, {
        challengeId,
        uid: fbUid,
        email: fbEmail,
        phone: '',
        maskedPhone: '',
        otpHash: '',
        needsPhoneBind: true,
        expiresAt: now + 5 * 60_000,
        attempts: 0,
        lastSentAt: 0,
      });
      res.json({
        ok: true,
        requiresOtp: true,
        needsPhoneBind: true,
        challengeId,
        expiresInSec: 300,
      });
      return;
    }

    // Rate-limit SMS sends per phone
    const recentSends = (otpSendHistory.get(boundPhone) || []).filter((t) => now - t < 15 * 60_000);
    if (recentSends.length >= 6) {
      res.status(429).json({ error: 'OTP limit reached for this number. Please try again in 15 minutes.' });
      return;
    }
    if (!getBulkSmsConfig().configured) {
      res.status(503).json({
        error:
          'BulkSMSBD SMS gateway is not configured on the server. Add BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in Settings -> Secrets.',
      });
      return;
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    try {
      const smsRes = await sendBulkSmsBd(boundPhone, `Your TWING BOX OTP is ${otpCode}`);
      if (!smsRes.ok) {
        res.status(502).json({ error: smsRes.error || 'Failed to send login OTP.' });
        return;
      }
    } catch {
      res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
      return;
    }

    const masked = maskPhone(boundPhone);
    loginChallenges.set(challengeId, {
      challengeId,
      uid: fbUid,
      email: fbEmail,
      phone: boundPhone,
      maskedPhone: masked,
      otpHash: hashValue(`login:${challengeId}:${otpCode}`),
      needsPhoneBind: false,
      expiresAt: now + 5 * 60_000,
      attempts: 0,
      lastSentAt: now,
    });
    otpSendHistory.set(boundPhone, [...recentSends, now]);

    res.json({
      ok: true,
      requiresOtp: true,
      needsPhoneBind: false,
      challengeId,
      maskedPhone: masked,
      expiresInSec: 300,
    });
  });

  // For legacy accounts without a bound phone: send 6-digit OTP to the entered phone during login
  app.post('/api/auth/login/bind-otp-send', rateLimit(15), async (req, res) => {
    const body = (req.body || {}) as { challengeId?: string; phone?: string };
    const challengeId = String(body.challengeId || '').trim();
    const challenge = loginChallenges.get(challengeId);
    if (!challenge || Date.now() > challenge.expiresAt) {
      loginChallenges.delete(challengeId);
      res.status(401).json({ error: 'Login session expired. Please sign in again.' });
      return;
    }
    const normalizedPhone = normalizeBdPhone(String(body.phone || ''));
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Please enter a valid Bangladesh mobile number (01XXXXXXXXX).' });
      return;
    }
    const existingOwner = findAccountByPhone(normalizedPhone);
    if (normalizedPhone === getSuperAdminPhone() || (existingOwner && existingOwner.uid !== challenge.uid)) {
      res.status(409).json({ error: 'This mobile number is already linked to another account. One mobile number can only create one account.' });
      return;
    }
    const cleanChallengeEmail = String(challenge.email || '').trim().toLowerCase();
    if (cleanChallengeEmail) {
      const existingEmailOwner = findAccountByEmail(cleanChallengeEmail);
      if (existingEmailOwner && existingEmailOwner.uid !== challenge.uid) {
        res.status(409).json({ error: 'This email address is already linked to another account. One email can only create one account.' });
        return;
      }
    }
    const now = Date.now();
    if (challenge.lastSentAt && now - challenge.lastSentAt < 60_000) {
      const waitSec = Math.ceil((60_000 - (now - challenge.lastSentAt)) / 1000);
      res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
      return;
    }
    if (!getBulkSmsConfig().configured) {
      res.status(503).json({
        error:
          'BulkSMSBD SMS gateway is not configured on the server. Add BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in Settings -> Secrets.',
      });
      return;
    }
    const otpCode = String(crypto.randomInt(100000, 1000000));
    try {
      const smsRes = await sendBulkSmsBd(normalizedPhone, `Your TWING BOX OTP is ${otpCode}`);
      if (!smsRes.ok) {
        res.status(502).json({ error: smsRes.error || 'Failed to send login OTP.' });
        return;
      }
    } catch {
      res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
      return;
    }
    const masked = maskPhone(normalizedPhone);
    challenge.phone = normalizedPhone;
    challenge.maskedPhone = masked;
    challenge.otpHash = hashValue(`login:${challengeId}:${otpCode}`);
    challenge.expiresAt = now + 5 * 60_000;
    challenge.attempts = 0;
    challenge.lastSentAt = now;
    res.json({ ok: true, maskedPhone: masked, expiresInSec: 300 });
  });

  // Resend login 2FA OTP
  app.post('/api/auth/login/resend', rateLimit(15), async (req, res) => {
    const body = (req.body || {}) as { challengeId?: string };
    const challengeId = String(body.challengeId || '').trim();
    const challenge = loginChallenges.get(challengeId);
    if (!challenge || Date.now() > challenge.expiresAt) {
      loginChallenges.delete(challengeId);
      res.status(401).json({ error: 'Login session expired. Please sign in again.' });
      return;
    }
    if (!challenge.phone) {
      res.status(400).json({ error: 'Please enter your mobile number first.' });
      return;
    }
    const now = Date.now();
    if (challenge.lastSentAt && now - challenge.lastSentAt < 60_000) {
      const waitSec = Math.ceil((60_000 - (now - challenge.lastSentAt)) / 1000);
      res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
      return;
    }
    const otpCode = String(crypto.randomInt(100000, 1000000));
    try {
      const smsRes = await sendBulkSmsBd(challenge.phone, `Your TWING BOX OTP is ${otpCode}`);
      if (!smsRes.ok) {
        res.status(502).json({ error: smsRes.error || 'Failed to resend OTP.' });
        return;
      }
    } catch {
      res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
      return;
    }
    challenge.otpHash = hashValue(`login:${challengeId}:${otpCode}`);
    challenge.expiresAt = now + 5 * 60_000;
    challenge.attempts = 0;
    challenge.lastSentAt = now;
    res.json({ ok: true, maskedPhone: challenge.maskedPhone, expiresInSec: 300 });
  });

  // Step 2 of mandatory 2-step login: Verify 6-digit SMS OTP before allowing account sign-in
  app.post('/api/auth/login/verify', rateLimit(25), (req, res) => {
    const body = (req.body || {}) as { challengeId?: string; otp?: string };
    const challengeId = String(body.challengeId || '').trim();
    const otp = String(body.otp || '').replace(/\s+/g, '');

    if (!challengeId || !/^\d{6}$/.test(otp)) {
      res.status(400).json({ error: 'Please enter a valid 6-digit OTP code.' });
      return;
    }
    const challenge = loginChallenges.get(challengeId);
    if (!challenge || !challenge.otpHash) {
      res.status(401).json({ error: 'No active login OTP found. Please sign in again.' });
      return;
    }
    if (Date.now() > challenge.expiresAt) {
      loginChallenges.delete(challengeId);
      res.status(401).json({ error: 'OTP has expired. Please request a new OTP.' });
      return;
    }
    if (challenge.attempts >= 5) {
      loginChallenges.delete(challengeId);
      res.status(429).json({ error: 'Too many wrong OTP attempts. Please sign in again.' });
      return;
    }

    const candidateHash = hashValue(`login:${challengeId}:${otp}`);
    if (!timingSafeHexEqual(challenge.otpHash, candidateHash)) {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) {
        loginChallenges.delete(challengeId);
        res.status(401).json({ error: 'Wrong OTP. Maximum attempts reached; sign in again.' });
        return;
      }
      res.status(401).json({ error: `Invalid OTP code. ${5 - challenge.attempts} attempts left.` });
      return;
    }

    // Consume challenge immediately (single-use)
    loginChallenges.delete(challengeId);

    // Mark phone as verified & keep email mapping updated
    const verifiedAt = new Date().toISOString();
    verifiedPhones[challenge.uid] = {
      uid: challenge.uid,
      phoneHash: hashPhoneStable(challenge.phone),
      maskedPhone: challenge.maskedPhone,
      phone: challenge.phone,
      email: challenge.email,
      verified: true,
      verifiedAt,
    };
    saveVerifiedPhonesAtomic();
    adminSub.upsertDirectoryFromPhone({
      uid: challenge.uid,
      maskedPhone: challenge.maskedPhone,
      email: challenge.email,
      verified: true,
      verifiedAt,
    });

    res.json({
      ok: true,
      email: challenge.email,
      maskedPhone: challenge.maskedPhone,
      phoneVerified: true,
    });
  });

  // Send 6-digit OTP via BulkSMSBD (never exposes OTP in response)
  app.post('/api/auth/otp/send', rateLimit(15), async (req, res) => {
    const body = (req.body || {}) as { phone?: string; purpose?: string };
    const purpose = body.purpose === 'super_admin_login' ? 'super_admin_login' : 'verify';
    const normalizedPhone = normalizeBdPhone(String(body.phone || ''));
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Please enter a valid Bangladesh mobile number (01XXXXXXXXX).' });
      return;
    }

    let uid: string | undefined;
    let email: string | undefined;
    if (purpose === 'super_admin_login') {
      if (normalizedPhone !== getSuperAdminPhone()) {
        res.status(403).json({ error: 'This mobile number is not authorized for Super Admin access.' });
        return;
      }
    } else {
      try {
        const user = await verifyFirebaseIdToken(req.headers.authorization);
        migrateVerifiedPhoneIfSameVerifiedEmail(user);
        uid = user.uid;
        email = user.email;
      } catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'Please sign in first.' });
        return;
      }
      const existingOwner = findAccountByPhone(normalizedPhone);
      if (normalizedPhone === getSuperAdminPhone() || (existingOwner && existingOwner.uid !== uid)) {
        res.status(409).json({ error: 'This mobile number is already linked to another account. One mobile number can only create one account.' });
        return;
      }
      const currentUserRec = verifiedPhones[uid!];
      if (currentUserRec?.verified && currentUserRec.phone && currentUserRec.phone !== normalizedPhone) {
        res.status(409).json({ error: 'This account already has a verified mobile number linked.' });
        return;
      }
      if (email) {
        const existingEmailOwner = findAccountByEmail(email);
        if (existingEmailOwner && existingEmailOwner.uid !== uid) {
          res.status(409).json({ error: 'This email address is already linked to another account. One email can only create one account.' });
          return;
        }
      }
    }

    const now = Date.now();
    const key = purpose === 'super_admin_login' ? 'super_admin' : `verify:${uid}:${normalizedPhone}`;
    const existing = otpStore.get(key);
    if (existing && now - existing.lastSentAt < 60_000) {
      const waitSec = Math.ceil((60_000 - (now - existing.lastSentAt)) / 1000);
      res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
      return;
    }

    const recentSends = (otpSendHistory.get(normalizedPhone) || []).filter((t) => now - t < 15 * 60_000);
    if (recentSends.length >= 5) {
      res.status(429).json({ error: 'OTP limit reached for this number. Please try again in 15 minutes.' });
      return;
    }

    if (!getBulkSmsConfig().configured) {
      res.status(503).json({
        error:
          'BulkSMSBD SMS gateway is not configured on the server. Add BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in Settings -> Secrets.',
      });
      return;
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    const message =
      purpose === 'super_admin_login'
        ? `Your TWING BOX OTP is ${otpCode}`
        : `Your TWING BOX OTP is ${otpCode}`;

    let smsMessageId: string | undefined;
    try {
      const smsRes = await sendBulkSmsBd(normalizedPhone, message);
      if (!smsRes.ok) {
        res.status(502).json({ error: smsRes.error || 'Failed to send SMS OTP.' });
        return;
      }
      smsMessageId = smsRes.messageId;
    } catch {
      res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
      return;
    }

    otpStore.set(key, {
      key,
      otpHash: hashValue(`${key}:${otpCode}`),
      purpose,
      uid,
      email,
      phone: normalizedPhone,
      expiresAt: now + 5 * 60_000,
      attempts: 0,
      lastSentAt: now,
    });
    otpSendHistory.set(normalizedPhone, [...recentSends, now]);

    res.json({
      ok: true,
      maskedPhone: maskPhone(normalizedPhone),
      expiresInSec: 300,
      ...(smsMessageId ? { messageId: smsMessageId } : {}),
    });
  });

  // Verify 6-digit OTP strictly (constant-time hash check, max 5 wrong guesses)
  app.post('/api/auth/otp/verify', rateLimit(25), async (req, res) => {
    const body = (req.body || {}) as { phone?: string; otp?: string; purpose?: string };
    const purpose = body.purpose === 'super_admin_login' ? 'super_admin_login' : 'verify';
    const normalizedPhone = normalizeBdPhone(String(body.phone || ''));
    const otp = String(body.otp || '').replace(/\s+/g, '');

    if (!normalizedPhone) {
      res.status(400).json({ error: 'Invalid mobile number.' });
      return;
    }
    if (!/^\d{6}$/.test(otp)) {
      res.status(400).json({ error: 'Please enter a valid 6-digit OTP code.' });
      return;
    }

    let uid: string | undefined;
    if (purpose === 'super_admin_login') {
      if (normalizedPhone !== getSuperAdminPhone()) {
        res.status(403).json({ error: 'This mobile number is not authorized for Super Admin access.' });
        return;
      }
    } else {
      try {
        const user = await verifyFirebaseIdToken(req.headers.authorization);
        uid = user.uid;
      } catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'Please sign in first.' });
        return;
      }
    }

    const key = purpose === 'super_admin_login' ? 'super_admin' : `verify:${uid}:${normalizedPhone}`;
    const entry = otpStore.get(key);
    if (!entry) {
      res.status(401).json({ error: 'No active OTP found. Please request a new OTP.' });
      return;
    }
    if (Date.now() > entry.expiresAt) {
      otpStore.delete(key);
      res.status(401).json({ error: 'OTP has expired. Please request a new OTP.' });
      return;
    }
    if (entry.attempts >= 5) {
      otpStore.delete(key);
      res.status(429).json({ error: 'Too many wrong OTP attempts. Request a new OTP.' });
      return;
    }

    const candidateHash = hashValue(`${key}:${otp}`);
    if (!timingSafeHexEqual(entry.otpHash, candidateHash)) {
      entry.attempts += 1;
      if (purpose === 'super_admin_login') {
        adminSub.recordFailedLogin(
          maskPhone(normalizedPhone),
          (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local',
          'Invalid Super Admin OTP attempt'
        );
      }
      if (entry.attempts >= 5) {
        otpStore.delete(key);
        res.status(401).json({ error: 'Wrong OTP. Maximum attempts reached; request a new OTP.' });
        return;
      }
      res.status(401).json({ error: `Invalid OTP code. ${5 - entry.attempts} attempts left.` });
      return;
    }

    // Consume OTP immediately so it cannot be replayed
    otpStore.delete(key);

    if (purpose === 'super_admin_login') {
      const { token, expiresAt, jti } = createSuperAdminToken(normalizedPhone);
      adminSub.recordSessionStart(jti, maskPhone(normalizedPhone), req);
      res.json({
        ok: true,
        role: 'super_admin',
        token,
        maskedPhone: maskPhone(normalizedPhone),
        expiresAt,
      });
      return;
    }

    // Creator mobile verification
    const maskedPhone = maskPhone(normalizedPhone);
    const verifiedAt = new Date().toISOString();
    let userEmail = verifiedPhones[uid!]?.email;
    let emailVerifiedNow = false;
    try {
      const u = await verifyFirebaseIdToken(req.headers.authorization);
      migrateVerifiedPhoneIfSameVerifiedEmail(u);
      if (!userEmail) userEmail = u.email;
      emailVerifiedNow = u.emailVerified;
    } catch {
      // ignore
    }
    const existingOwnerAtVerify = findAccountByPhone(normalizedPhone);
    if (normalizedPhone === getSuperAdminPhone() || (existingOwnerAtVerify && existingOwnerAtVerify.uid !== uid!)) {
      res.status(409).json({ error: 'This mobile number is already linked to another account.' });
      return;
    }
    const cleanVerifiedEmail = String(userEmail || '').trim().toLowerCase();
    if (cleanVerifiedEmail) {
      const existingEmailOwner = findAccountByEmail(cleanVerifiedEmail);
      if (existingEmailOwner && existingEmailOwner.uid !== uid!) {
        res.status(409).json({ error: 'This email address is already linked to another account.' });
        return;
      }
    }
    const existingSelf = verifiedPhones[uid!];
    if (existingSelf?.verified && existingSelf.phone && existingSelf.phone !== normalizedPhone) {
      res.status(409).json({ error: 'This account already has a verified mobile number linked.' });
      return;
    }
    verifiedPhones[uid!] = {
      uid: uid!,
      phoneHash: hashPhoneStable(normalizedPhone),
      maskedPhone,
      phone: normalizedPhone,
      email: cleanVerifiedEmail || undefined,
      emailHash: cleanVerifiedEmail ? hashEmailStable(cleanVerifiedEmail) : undefined,
      verified: true,
      verifiedAt,
    };
    saveVerifiedPhonesAtomic();
    adminSub.upsertDirectoryFromPhone({
      uid: uid!,
      maskedPhone,
      email: userEmail || undefined,
      verified: true,
      verifiedAt,
      emailVerified: emailVerifiedNow,
    });

    res.json({
      ok: true,
      phoneVerified: true,
      maskedPhone,
    });
  });

  // Super Admin Overview (accepts Super Admin OTP Bearer token OR verified admin Firebase ID token)
  app.get('/api/admin/overview', rateLimit(60), async (req, res) => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    if (!sa) {
      try {
        const fbUser = await verifyFirebaseIdToken(req.headers.authorization);
        if (!fbUser.isAdmin) {
          res.status(403).json({ error: 'Admin access required.' });
          return;
        }
      } catch {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
    }

    const dirStats = adminSub.getDirectoryStats();
    res.json({
      storage: buildStorageStats(),
      verifiedCreatorsCount: dirStats.verifiedChannelOwners,
      phoneVerifiedCount: Object.values(verifiedPhones).filter((v) => v.verified !== false).length,
      totalUsersCount: dirStats.totalUsers,
      regularUsersCount: dirStats.regularUsers,
      verifiedChannelsCount: dirStats.verifiedChannels,
      bulksmsConfigured: getBulkSmsConfig().configured,
      r2Configured: R2_CONFIGURED,
      rtmpConfigured: RTMP_CONFIGURED,
      adsenseConfigured: ADSENSE_CONFIGURED,
      superAdminMaskedPhone: maskPhone(getSuperAdminPhone()),
      activeSessionsCount: adminSub.getActiveSessionsCount(),
      securityAlertsCount: adminSub.getSecurityAlertsCount(),
      backupsCount: adminSub.getBackupsCount(),
      uptimeSec: Math.round(process.uptime()),
      controls: adminSub.getPlatformState().controls,
    });
  });

  // Helper: Require strictly authenticated Super Admin (OTP session OR verified primary Firebase admin)
  const requireSuperAdminIdentityAuth = async (
    req: express.Request,
    res: express.Response
  ): Promise<{ id: string; label: string; via: 'otp_session' | 'firebase'; jti?: string } | null> => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    if (sa) {
      return {
        id: 'primary-super-admin',
        label: `Super Admin (${sa.phoneMasked})`,
        via: 'otp_session',
        jti: sa.jti,
      };
    }
    try {
      const fbUser = await verifyFirebaseIdToken(req.headers.authorization);
      if (!fbUser.isAdmin || !fbUser.emailVerified) {
        res.status(403).json({ error: 'Primary Super Admin access required.' });
        return null;
      }
      return {
        id: fbUser.uid,
        label: fbUser.email || 'Primary Super Admin',
        via: 'firebase',
      };
    } catch {
      res.status(401).json({ error: 'Authentication required.' });
      return null;
    }
  };

  // Read current persisted Super Admin identity (mobile & email) — strictly Super Admin only
  app.get('/api/admin/identity', rateLimit(30), async (req, res) => {
    const actor = await requireSuperAdminIdentityAuth(req, res);
    if (!actor) return;
    res.json({
      ok: true,
      phoneLocal: formatBdPhoneLocal(superAdminIdentity.phone),
      phoneMasked: maskPhone(superAdminIdentity.phone),
      email: superAdminIdentity.email,
      updatedAt: superAdminIdentity.updatedAt,
      updatedBy: superAdminIdentity.updatedBy,
      bulksmsConfigured: getBulkSmsConfig().configured,
    });
  });

  // Step 1: Send 6-digit SMS OTP to the CURRENT Super Admin mobile number before updating phone/email
  app.post('/api/admin/identity/send-otp', rateLimit(10), async (req, res) => {
    const actor = await requireSuperAdminIdentityAuth(req, res);
    if (!actor) return;

    const body = (req.body || {}) as { newPhone?: string; newEmail?: string };
    const rawNewPhone = String(body.newPhone || '').trim();
    const rawNewEmail = String(body.newEmail || '').trim().toLowerCase();

    if (!rawNewPhone && !rawNewEmail) {
      res.status(400).json({ error: 'Enter a new mobile number or new email address first.' });
      return;
    }
    if (rawNewPhone) {
      const normNew = normalizeBdPhone(rawNewPhone);
      if (!normNew) {
        res.status(400).json({ error: 'Invalid Bangladesh mobile number format (use 01XXXXXXXXX).' });
        return;
      }
      const existingOwner = findAccountByPhone(normNew);
      if (existingOwner && normNew !== getSuperAdminPhone()) {
        res.status(409).json({ error: 'This mobile number is already registered to a regular account.' });
        return;
      }
    }
    if (rawNewEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawNewEmail)) {
      res.status(400).json({ error: 'Invalid email address format.' });
      return;
    }

    const currentPhone = getSuperAdminPhone();
    const now = Date.now();
    const key = 'super_admin_identity_change';
    const existing = otpStore.get(key);
    if (existing && now - existing.lastSentAt < 60_000) {
      const waitSec = Math.ceil((60_000 - (now - existing.lastSentAt)) / 1000);
      res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
      return;
    }
    const recentSends = (otpSendHistory.get(currentPhone) || []).filter((t) => now - t < 15 * 60_000);
    if (recentSends.length >= 5) {
      res.status(429).json({ error: 'OTP limit reached for this number. Please try again in 15 minutes.' });
      return;
    }
    if (!getBulkSmsConfig().configured) {
      res.status(503).json({
        error:
          'BulkSMSBD SMS gateway is not configured on the server. Add BULKSMSBD_API_KEY and BULKSMSBD_SENDER_ID in Secrets.',
      });
      return;
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    try {
      const smsRes = await sendBulkSmsBd(
        currentPhone,
        `Your TWING BOX Super Admin change OTP is ${otpCode}. Do not share it.`
      );
      if (!smsRes.ok) {
        res.status(502).json({ error: smsRes.error || 'Failed to send SMS OTP.' });
        return;
      }
    } catch {
      res.status(502).json({ error: 'Could not reach BulkSMSBD SMS service.' });
      return;
    }

    otpStore.set(key, {
      key,
      otpHash: hashValue(`${key}:${otpCode}`),
      purpose: 'super_admin_identity_change',
      phone: currentPhone,
      expiresAt: now + 5 * 60_000,
      attempts: 0,
      lastSentAt: now,
    });
    otpSendHistory.set(currentPhone, [...recentSends, now]);

    res.json({
      ok: true,
      sentToMaskedPhone: maskPhone(currentPhone),
      expiresInSec: 300,
    });
  });

  // Step 2: Verify OTP sent to current Super Admin mobile and atomically update persisted phone/email
  app.post('/api/admin/identity/update', rateLimit(10), async (req, res) => {
    const actor = await requireSuperAdminIdentityAuth(req, res);
    if (!actor) return;

    const body = (req.body || {}) as { otp?: string; newPhone?: string; newEmail?: string };
    const otp = String(body.otp || '').trim();
    const rawNewPhone = String(body.newPhone || '').trim();
    const rawNewEmail = String(body.newEmail || '').trim().toLowerCase();

    if (!/^\d{6}$/.test(otp)) {
      res.status(400).json({ error: 'Please enter a valid 6-digit OTP code.' });
      return;
    }
    if (!rawNewPhone && !rawNewEmail) {
      res.status(400).json({ error: 'Provide a new mobile number or email to update.' });
      return;
    }

    let nextPhone = superAdminIdentity.phone;
    if (rawNewPhone) {
      const normNew = normalizeBdPhone(rawNewPhone);
      if (!normNew) {
        res.status(400).json({ error: 'Invalid Bangladesh mobile number format (use 01XXXXXXXXX).' });
        return;
      }
      const existingOwner = findAccountByPhone(normNew);
      if (existingOwner && normNew !== getSuperAdminPhone()) {
        res.status(409).json({ error: 'This mobile number is already registered to a regular account.' });
        return;
      }
      nextPhone = normNew;
    }

    let nextEmail = superAdminIdentity.email;
    if (rawNewEmail) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawNewEmail)) {
        res.status(400).json({ error: 'Invalid email address format.' });
        return;
      }
      nextEmail = rawNewEmail;
    }

    const key = 'super_admin_identity_change';
    const entry = otpStore.get(key);
    if (!entry) {
      res.status(401).json({ error: 'No active OTP found. Please request a new OTP first.' });
      return;
    }
    if (Date.now() > entry.expiresAt) {
      otpStore.delete(key);
      res.status(401).json({ error: 'OTP expired. Please request a new OTP.' });
      return;
    }
    if (entry.attempts >= 5) {
      otpStore.delete(key);
      res.status(429).json({ error: 'Too many wrong OTP attempts. Please request a new OTP.' });
      return;
    }

    const candidateHash = hashValue(`${key}:${otp}`);
    if (!timingSafeHexEqual(entry.otpHash, candidateHash)) {
      entry.attempts += 1;
      const clientIp =
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local';
      adminSub.recordFailedLogin(
        `identity-change:${maskPhone(superAdminIdentity.phone)}`,
        clientIp,
        'Invalid OTP on Super Admin phone/email update'
      );
      if (entry.attempts >= 5) {
        otpStore.delete(key);
        res.status(401).json({ error: 'Wrong OTP. Maximum attempts reached; request a new OTP.' });
        return;
      }
      res.status(401).json({ error: `Invalid OTP code. ${5 - entry.attempts} attempts left.` });
      return;
    }

    // Consume OTP immediately to prevent replay
    otpStore.delete(key);

    const prevPhoneMasked = maskPhone(superAdminIdentity.phone);
    const prevEmail = superAdminIdentity.email;
    const updated: SuperAdminIdentity = {
      phone: nextPhone,
      email: nextEmail,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.label,
    };
    saveSuperAdminIdentityAtomic(updated);
    superAdminIdentity = updated;

    const nextPhoneMasked = maskPhone(nextPhone);
    adminSub.updatePrimaryStaffIdentity(nextEmail, nextPhoneMasked);

    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local';
    adminSub.appendAudit({
      actorId: actor.id,
      actorRole: 'super_admin',
      actorLabel: actor.label,
      action: 'super_admin.identity_updated',
      targetType: 'super_admin',
      targetId: 'primary-super-admin',
      previousValue: `${prevPhoneMasked} / ${prevEmail}`,
      newValue: `${nextPhoneMasked} / ${nextEmail}`,
      ip: clientIp,
      status: 'success',
    });

    // If caller was using an OTP session token, issue a fresh token with the new masked phone
    let refreshedSession: { token: string; maskedPhone: string; expiresAt: number } | undefined;
    if (actor.via === 'otp_session') {
      const fresh = createSuperAdminToken(nextPhone);
      adminSub.recordSessionStart(fresh.jti, nextPhoneMasked, req);
      if (actor.jti) revokedAdminTokenJtis.add(actor.jti);
      refreshedSession = {
        token: fresh.token,
        maskedPhone: nextPhoneMasked,
        expiresAt: fresh.expiresAt,
      };
    }

    res.json({
      ok: true,
      phoneLocal: formatBdPhoneLocal(updated.phone),
      phoneMasked: nextPhoneMasked,
      email: updated.email,
      updatedAt: updated.updatedAt,
      updatedBy: updated.updatedBy,
      refreshedSession,
    });
  });

  // Protected list of stored files for Super Admin moderation (works with Phone OTP session or Firebase Admin)
  app.get('/api/admin/files', rateLimit(60), async (req, res) => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    if (!sa) {
      try {
        const fbUser = await verifyFirebaseIdToken(req.headers.authorization);
        if (!fbUser.isAdmin) {
          res.status(403).json({ error: 'Admin access required.' });
          return;
        }
      } catch {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
    }

    const files = Object.values(manifest)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 200)
      .map((e) => ({
        fileId: e.fileId,
        kind: e.kind,
        ext: e.ext,
        mimeType: e.mimeType,
        sizeBytes: e.sizeBytes,
        originalName: e.originalName,
        ownerUid: e.ownerUid,
        createdAt: e.createdAt,
        url: `/api/media/${e.kind}/${e.fileId}`,
      }));
    res.json({ files });
  });

  app.post('/api/admin/logout', (req, res) => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    if (sa) {
      revokedAdminTokenJtis.add(sa.jti);
    }
    res.json({ ok: true });
  });

  // Direct browser-to-R2 presigned upload initialization (authenticated)
  app.post('/api/storage/r2/presign', rateLimit(60), async (req, res) => {
    if (!R2_CONFIGURED) {
      res.status(503).json({ error: 'Cloudflare R2 is not configured yet.', r2Configured: false });
      return;
    }
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }

    const body = (req.body || {}) as {
      kind?: string;
      filename?: string;
      mimeType?: string;
      sizeBytes?: number;
    };
    const kindParam = String(body.kind || '').trim() as MediaKind;
    if (!VALID_KINDS.has(kindParam) || kindParam === 'subtitle') {
      res.status(400).json({ error: 'Invalid upload kind for direct R2 upload.' });
      return;
    }

    const liveControls = adminSub.getPlatformState().controls;
    if (!user.isAdmin && (liveControls.emergencyLockdown || liveControls.temporaryShutdown)) {
      res.status(503).json({ error: 'Platform uploads are temporarily locked by the administrator.' });
      return;
    }
    if (!user.isAdmin) {
      const dirUser = adminSub.getUserRecord(user.uid);
      const dirCh = adminSub.getChannelRecord(user.uid);
      if (dirUser?.banned || dirUser?.suspended || dirCh?.suspended) {
        res.status(403).json({ error: 'Your account or channel is currently suspended from uploading.' });
        return;
      }
    }
    if (kindParam === 'video' && !user.isAdmin && !liveControls.uploadEnabled) {
      res.status(403).json({ error: 'Video uploading is currently disabled by the administrator.' });
      return;
    }
    if (kindParam === 'video' && !user.isAdmin) {
      if (!user.emailVerified) {
        res.status(403).json({ error: 'Please verify your email address before uploading videos.' });
        return;
      }
      if (!verifiedPhones[user.uid] || verifiedPhones[user.uid].verified === false) {
        res.status(403).json({ error: 'Please verify your mobile number via SMS OTP before uploading videos.' });
        return;
      }
    }

    const maxSize =
      kindParam === 'video'
        ? Math.min(MAX_BYTES.video, adminSub.getEffectiveMaxVideoBytes())
        : MAX_BYTES[kindParam];
    const sizeBytes = Number(body.sizeBytes || 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxSize) {
      res.status(413).json({
        error: `File must be between 1 byte and ${Math.round(maxSize / (1024 * 1024))} MB.`,
      });
      return;
    }

    const originalName = String(body.filename || `${kindParam}_upload`).slice(0, 120);
    const resolved = r2Storage.resolveMimeAndExt(kindParam, String(body.mimeType || ''), originalName);
    if (!resolved) {
      res.status(415).json({
        error:
          kindParam === 'video'
            ? 'Unsupported video format. Please select a valid video file.'
            : 'Unsupported image format. Upload JPG, PNG, or WebP.',
      });
      return;
    }

    // Prune stale pending records older than 20 minutes
    const cutoff = Date.now() - 20 * 60_000;
    for (const [k, v] of pendingR2Uploads.entries()) {
      if (v.createdAtMs < cutoff) pendingR2Uploads.delete(k);
    }

    const fileId = crypto.randomUUID();
    const objectKey = r2Storage.buildObjectKey(kindParam, fileId, resolved.ext);
    try {
      const uploadUrl = await r2Storage.createPresignedUploadUrl({
        objectKey,
        mimeType: resolved.mimeType,
        sizeBytes,
        expiresInSec: 900,
      });
      pendingR2Uploads.set(fileId, {
        fileId,
        kind: kindParam,
        ext: resolved.ext,
        mimeType: resolved.mimeType,
        sizeBytes,
        originalName,
        objectKey,
        ownerUid: user.uid,
        createdAtMs: Date.now(),
      });
      res.json({
        fileId,
        kind: kindParam,
        objectKey,
        uploadUrl,
        mimeType: resolved.mimeType,
        ext: resolved.ext,
        publicUrl: r2Storage.getPublicUrl(objectKey),
      });
    } catch {
      res.status(502).json({ error: 'Could not initialize Cloudflare R2 upload.' });
    }
  });

  // Finalize and verify a direct browser-to-R2 upload (authenticated, same owner)
  app.post('/api/storage/r2/complete', rateLimit(60), async (req, res) => {
    if (!R2_CONFIGURED) {
      res.status(503).json({ error: 'Cloudflare R2 is not configured yet.' });
      return;
    }
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }
    const fileId = String((req.body as { fileId?: string } | undefined)?.fileId || '').trim();
    if (!isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid file identifier.' });
      return;
    }
    const pending = pendingR2Uploads.get(fileId);
    if (!pending) {
      res.status(404).json({ error: 'Upload session not found or expired.' });
      return;
    }
    if (pending.ownerUid !== user.uid && !user.isAdmin) {
      res.status(403).json({ error: 'You do not own this upload session.' });
      return;
    }
    const maxSize =
      pending.kind === 'video'
        ? Math.min(MAX_BYTES.video, adminSub.getEffectiveMaxVideoBytes())
        : MAX_BYTES[pending.kind];
    const meta = await r2Storage.headObject(pending.objectKey);
    if (!meta || meta.sizeBytes <= 0 || meta.sizeBytes > maxSize) {
      if (meta && meta.sizeBytes > maxSize) {
        void r2Storage.deleteObject(pending.objectKey).catch(() => {});
      }
      pendingR2Uploads.delete(fileId);
      res.status(400).json({ error: 'Uploaded file could not be verified in Cloudflare R2.' });
      return;
    }

    const publicUrl = r2Storage.getPublicUrl(pending.objectKey) || undefined;
    const entry: ManifestEntry = {
      fileId: pending.fileId,
      kind: pending.kind,
      ext: pending.ext,
      mimeType: pending.mimeType,
      sizeBytes: meta.sizeBytes,
      originalName: pending.originalName,
      ownerUid: pending.ownerUid,
      createdAt: new Date().toISOString(),
      storage: 'r2',
      objectKey: pending.objectKey,
      publicUrl,
    };
    manifest[fileId] = entry;
    saveManifestAtomic();
    pendingR2Uploads.delete(fileId);
    if (entry.kind === 'video') {
      videoOptimizer.enqueue(entry.fileId);
    }

    res.status(201).json({
      fileId: entry.fileId,
      kind: entry.kind,
      url: entry.kind === 'video' ? `/api/media/video/${entry.fileId}` : (publicUrl || `/api/media/${entry.kind}/${entry.fileId}`),
      ...(publicUrl ? { publicUrl } : {}),
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      ext: entry.ext,
      storage: 'r2',
    });
  });

  // Fast parallel Cloudflare R2 Multipart Upload: init / complete / abort
  app.post('/api/storage/r2/multipart/init', rateLimit(60), async (req, res) => {
    if (!R2_CONFIGURED) {
      res.status(503).json({ error: 'Cloudflare R2 is not configured yet.', r2Configured: false });
      return;
    }
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }
    const body = (req.body || {}) as {
      kind?: string;
      filename?: string;
      mimeType?: string;
      sizeBytes?: number;
    };
    const kindParam = String(body.kind || '').trim() as MediaKind;
    if (!VALID_KINDS.has(kindParam) || kindParam === 'subtitle') {
      res.status(400).json({ error: 'Invalid upload kind for multipart R2 upload.' });
      return;
    }

    const liveControls = adminSub.getPlatformState().controls;
    if (!user.isAdmin && (liveControls.emergencyLockdown || liveControls.temporaryShutdown)) {
      res.status(503).json({ error: 'Platform uploads are temporarily locked by the administrator.' });
      return;
    }
    if (!user.isAdmin) {
      const dirUser = adminSub.getUserRecord(user.uid);
      const dirCh = adminSub.getChannelRecord(user.uid);
      if (dirUser?.banned || dirUser?.suspended || dirCh?.suspended) {
        res.status(403).json({ error: 'Your account or channel is currently suspended from uploading.' });
        return;
      }
    }
    if (kindParam === 'video' && !user.isAdmin && !liveControls.uploadEnabled) {
      res.status(403).json({ error: 'Video uploading is currently disabled by the administrator.' });
      return;
    }
    if (kindParam === 'video' && !user.isAdmin) {
      if (!user.emailVerified) {
        res.status(403).json({ error: 'Please verify your email address before uploading videos.' });
        return;
      }
      if (!verifiedPhones[user.uid] || verifiedPhones[user.uid].verified === false) {
        res.status(403).json({ error: 'Please verify your mobile number via SMS OTP before uploading videos.' });
        return;
      }
    }

    const maxSize =
      kindParam === 'video'
        ? Math.min(MAX_BYTES.video, adminSub.getEffectiveMaxVideoBytes())
        : MAX_BYTES[kindParam];
    const sizeBytes = Number(body.sizeBytes || 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxSize) {
      res.status(413).json({
        error: `File must be between 1 byte and ${Math.round(maxSize / (1024 * 1024))} MB.`,
      });
      return;
    }

    const originalName = String(body.filename || `${kindParam}_upload`).slice(0, 120);
    const resolved = r2Storage.resolveMimeAndExt(kindParam, String(body.mimeType || ''), originalName);
    if (!resolved) {
      res.status(415).json({
        error: 'Unsupported video format. Please select a valid video file.',
      });
      return;
    }

    // Prune stale sessions older than 2 hours (huge multi-GB videos may take longer on slow mobile connections)
    const cutoff = Date.now() - 2 * 60 * 60_000;
    for (const [k, v] of pendingR2MultipartUploads.entries()) {
      if (v.createdAtMs < cutoff) {
        void r2Storage.abortMultipartUpload({ objectKey: v.objectKey, uploadId: v.uploadId });
        pendingR2MultipartUploads.delete(k);
      }
    }

    // Adaptive part size so any video (8 MB to 100 GB+) uploads smoothly with <= 260 presigned URLs
    // (S3/R2 min part size is 5 MB, max part size is 5 GB)
    const minAdaptivePart = sizeBytes > 1024 * 1024 * 1024
      ? Math.max(16 * 1024 * 1024, Math.ceil(sizeBytes / 250))
      : sizeBytes > 300 * 1024 * 1024
        ? 10 * 1024 * 1024
        : 6 * 1024 * 1024;
    const partSize = Math.min(500 * 1024 * 1024, Math.ceil(minAdaptivePart / (1024 * 1024)) * 1024 * 1024);
    const partCount = Math.ceil(sizeBytes / partSize);
    if (partCount < 1 || partCount > 500) {
      res.status(400).json({ error: 'Invalid file part count.' });
      return;
    }

    const fileId = crypto.randomUUID();
    const objectKey = r2Storage.buildObjectKey(kindParam, fileId, resolved.ext);
    try {
      const uploadId = await r2Storage.createMultipartUpload({
        objectKey,
        mimeType: resolved.mimeType,
      });
      const parts = await r2Storage.createPresignedPartUrls({
        objectKey,
        uploadId,
        partCount,
        expiresInSec: 3600,
      });
      pendingR2MultipartUploads.set(fileId, {
        fileId,
        kind: kindParam,
        ext: resolved.ext,
        mimeType: resolved.mimeType,
        sizeBytes,
        originalName,
        objectKey,
        ownerUid: user.uid,
        uploadId,
        partSize,
        partCount,
        createdAtMs: Date.now(),
      });
      res.json({
        fileId,
        partSize,
        partCount,
        parts,
        mimeType: resolved.mimeType,
        ext: resolved.ext,
      });
    } catch {
      res.status(502).json({ error: 'Could not initialize parallel Cloudflare R2 upload.' });
    }
  });

  app.post('/api/storage/r2/multipart/complete', rateLimit(60), async (req, res) => {
    if (!R2_CONFIGURED) {
      res.status(503).json({ error: 'Cloudflare R2 is not configured yet.' });
      return;
    }
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }
    const body = (req.body || {}) as {
      fileId?: string;
      parts?: { partNumber?: number; etag?: string }[];
    };
    const fileId = String(body.fileId || '').trim();
    if (!isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid file identifier.' });
      return;
    }
    const pending = pendingR2MultipartUploads.get(fileId);
    if (!pending) {
      res.status(404).json({ error: 'Multipart upload session not found or expired.' });
      return;
    }
    if (pending.ownerUid !== user.uid && !user.isAdmin) {
      res.status(403).json({ error: 'You do not own this upload session.' });
      return;
    }

    try {
      let s3Parts: { PartNumber: number; ETag: string }[] = Array.isArray(body.parts)
        ? body.parts
            .filter((p) => Number.isFinite(Number(p.partNumber)) && typeof p.etag === 'string' && p.etag.trim().length > 0)
            .map((p) => ({
              PartNumber: Number(p.partNumber),
              ETag: String(p.etag).replace(/"/g, '').trim(),
            }))
        : [];

      // If browser CORS didn't expose ETag headers, fetch authoritative ETags directly from R2!
      if (s3Parts.length < pending.partCount) {
        s3Parts = await r2Storage.listUploadedParts({
          objectKey: pending.objectKey,
          uploadId: pending.uploadId,
        });
      }
      if (s3Parts.length < pending.partCount) {
        res.status(400).json({ error: `Incomplete upload (${s3Parts.length}/${pending.partCount} parts received).` });
        return;
      }

      await r2Storage.completeMultipartUpload({
        objectKey: pending.objectKey,
        uploadId: pending.uploadId,
        parts: s3Parts,
      });

      const maxSize =
        pending.kind === 'video'
          ? Math.min(MAX_BYTES.video, adminSub.getEffectiveMaxVideoBytes())
          : MAX_BYTES[pending.kind];
      const meta = await r2Storage.headObject(pending.objectKey);
      if (!meta || meta.sizeBytes <= 0 || meta.sizeBytes > maxSize) {
        if (meta && meta.sizeBytes > maxSize) {
          void r2Storage.deleteObject(pending.objectKey).catch(() => {});
        }
        pendingR2MultipartUploads.delete(fileId);
        res.status(400).json({ error: 'Uploaded multipart file could not be verified in Cloudflare R2.' });
        return;
      }

      const publicUrl = r2Storage.getPublicUrl(pending.objectKey) || undefined;
      const entry: ManifestEntry = {
        fileId: pending.fileId,
        kind: pending.kind,
        ext: pending.ext,
        mimeType: pending.mimeType,
        sizeBytes: meta.sizeBytes,
        originalName: pending.originalName,
        ownerUid: pending.ownerUid,
        createdAt: new Date().toISOString(),
        storage: 'r2',
        objectKey: pending.objectKey,
        publicUrl,
      };
      manifest[fileId] = entry;
      saveManifestAtomic();
      pendingR2MultipartUploads.delete(fileId);
      if (entry.kind === 'video') {
        videoOptimizer.enqueue(entry.fileId);
      }

      res.status(201).json({
        fileId: entry.fileId,
        kind: entry.kind,
        url: entry.kind === 'video' ? `/api/media/video/${entry.fileId}` : (publicUrl || `/api/media/${entry.kind}/${entry.fileId}`),
        ...(publicUrl ? { publicUrl } : {}),
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        ext: entry.ext,
        storage: 'r2',
      });
    } catch {
      res.status(502).json({ error: 'Failed to finalize parallel Cloudflare R2 upload.' });
    }
  });

  app.post('/api/storage/r2/multipart/abort', rateLimit(60), async (req, res) => {
    try {
      const user = await verifyFirebaseIdToken(req.headers.authorization);
      const fileId = String((req.body as { fileId?: string } | undefined)?.fileId || '').trim();
      const pending = pendingR2MultipartUploads.get(fileId);
      if (pending && (pending.ownerUid === user.uid || user.isAdmin)) {
        await r2Storage.abortMultipartUpload({ objectKey: pending.objectKey, uploadId: pending.uploadId });
        pendingR2MultipartUploads.delete(fileId);
      }
      res.json({ ok: true });
    } catch {
      res.json({ ok: true });
    }
  });

  // Streaming binary upload endpoint (authenticated with Firebase ID Token)
  app.post('/api/storage/upload', rateLimit(60), async (req, res) => {
    let user: VerifiedUser;
    try {
      user = await verifyFirebaseIdToken(req.headers.authorization);
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
      return;
    }

    const kindParam = String(req.query.kind || '').trim() as MediaKind;
    if (!VALID_KINDS.has(kindParam)) {
      res.status(400).json({ error: 'Invalid upload kind.' });
      return;
    }

    // Enforce global platform controls (uploads & emergency lockdown)
    const liveControls = adminSub.getPlatformState().controls;
    if (!user.isAdmin && (liveControls.emergencyLockdown || liveControls.temporaryShutdown)) {
      res.status(503).json({ error: 'Platform uploads are temporarily locked by the administrator.' });
      return;
    }
    if (!user.isAdmin) {
      const dirUser = adminSub.getUserRecord(user.uid);
      const dirCh = adminSub.getChannelRecord(user.uid);
      if (dirUser?.banned || dirUser?.suspended || dirCh?.suspended) {
        res.status(403).json({ error: 'Your account or channel is currently suspended from uploading.' });
        return;
      }
    }
    if (kindParam === 'video' && !user.isAdmin && !liveControls.uploadEnabled) {
      res.status(403).json({ error: 'Video uploading is currently disabled by the administrator.' });
      return;
    }

    // Enforce both email & mobile verification before publishing videos (admins exempt)
    if (kindParam === 'video' && !user.isAdmin) {
      if (!user.emailVerified) {
        res.status(403).json({ error: 'Please verify your email address before uploading videos.' });
        return;
      }
      if (!verifiedPhones[user.uid] || verifiedPhones[user.uid].verified === false) {
        res.status(403).json({ error: 'Please verify your mobile number via SMS OTP before uploading videos.' });
        return;
      }
    }

    const maxSize =
      kindParam === 'video'
        ? Math.min(MAX_BYTES.video, adminSub.getEffectiveMaxVideoBytes())
        : MAX_BYTES[kindParam];
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > maxSize) {
      res.status(413).json({
        error: `File exceeds ${Math.round(maxSize / (1024 * 1024))} MB limit.`,
      });
      return;
    }

    const rawOriginalName = String(req.query.name || `${kindParam}_upload`).slice(0, 120);
    const fileId = crypto.randomUUID();
    const tmpPath = resolveConfinedPath(kindParam, `${fileId}.uploading`);
    if (!tmpPath) {
      res.status(400).json({ error: 'Invalid upload path.' });
      return;
    }

    const writeStream = fs.createWriteStream(tmpPath, { highWaterMark: 1024 * 1024 });
    let receivedBytes = 0;
    let firstChunk: Buffer | null = null;
    let detected: { ext: string; mimeType: string } | null = null;
    let aborted = false;

    const cleanupTmp = () => {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    };

    const fail = (status: number, message: string) => {
      if (aborted) return;
      aborted = true;
      writeStream.destroy();
      cleanupTmp();
      if (!res.headersSent) {
        res.status(status).json({ error: message });
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxSize) {
        fail(413, `File exceeds ${Math.round(maxSize / (1024 * 1024))} MB limit.`);
        req.destroy();
        return;
      }

      if (!detected) {
        firstChunk = firstChunk ? Buffer.concat([firstChunk, chunk]) : Buffer.from(chunk);
        const minCheckLen = kindParam === 'subtitle' ? 16 : 16;
        if (firstChunk.length >= minCheckLen) {
          detected = detectFileType(
            kindParam,
            firstChunk,
            rawOriginalName,
            String(req.headers['content-type'] || '')
          );
          if (!detected) {
            fail(
              415,
              kindParam === 'video'
                ? 'Unsupported video format. Please select a valid video file.'
                : kindParam === 'subtitle'
                  ? 'Unsupported subtitle format. Upload a valid .vtt or .srt file.'
                  : 'Unsupported image format. Upload JPG, PNG, or WebP.'
            );
            req.destroy();
            return;
          }
        }
      }

      if (!writeStream.write(chunk)) {
        req.pause();
        writeStream.once('drain', () => req.resume());
      }
    });

    req.on('aborted', () => fail(499, 'Upload cancelled.'));
    req.on('error', () => fail(500, 'Upload stream failed.'));
    writeStream.on('error', () => fail(500, 'Storage write failed.'));

    req.on('end', () => {
      if (aborted) return;
      if (!detected && firstChunk) {
        detected = detectFileType(
          kindParam,
          firstChunk,
          rawOriginalName,
          String(req.headers['content-type'] || '')
        );
      }
      if (receivedBytes === 0 || !detected) {
        fail(400, 'Empty or unsupported file uploaded.');
        return;
      }

      const finalDetected = detected;
      writeStream.end(() => {
        if (aborted) return;
        const finalPath = resolveConfinedPath(kindParam, `${fileId}.${finalDetected.ext}`);
        if (!finalPath) {
          cleanupTmp();
          res.status(500).json({ error: 'Storage path error.' });
          return;
        }
        try {
          if (kindParam === 'subtitle') {
            const rawText = fs.readFileSync(tmpPath, 'utf8');
            const vttText = convertSrtToVtt(rawText);
            fs.writeFileSync(finalPath, vttText, 'utf8');
            cleanupTmp();
          } else {
            fs.renameSync(tmpPath, finalPath);
          }

          const sizeBytes = fs.statSync(finalPath).size;
          const finishUpload = (extra: Partial<ManifestEntry>, publicUrl?: string) => {
            const entry: ManifestEntry = {
              fileId,
              kind: kindParam,
              ext: finalDetected.ext,
              mimeType: finalDetected.mimeType,
              sizeBytes,
              originalName: rawOriginalName,
              ownerUid: user.uid,
              createdAt: new Date().toISOString(),
              ...extra,
            };
            manifest[fileId] = entry;
            saveManifestAtomic();
            if (kindParam === 'video') {
              videoOptimizer.enqueue(fileId);
            }

            res.status(201).json({
              fileId,
              kind: kindParam,
              url: kindParam === 'video' ? `/api/media/video/${fileId}` : (publicUrl || `/api/media/${kindParam}/${fileId}`),
              ...(publicUrl ? { publicUrl } : {}),
              mimeType: entry.mimeType,
              sizeBytes: entry.sizeBytes,
              ext: entry.ext,
              storage: entry.storage || 'local',
            });
          };

          if (R2_CONFIGURED) {
            const objectKey = r2Storage.buildObjectKey(kindParam, fileId, finalDetected.ext);
            void r2Storage
              .putObjectFromFile({
                objectKey,
                filePath: finalPath,
                mimeType: finalDetected.mimeType,
              })
              .then(() => {
                try {
                  if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
                } catch {
                  // ignore local cleanup error
                }
                const publicUrl = r2Storage.getPublicUrl(objectKey) || undefined;
                finishUpload({ storage: 'r2', objectKey, publicUrl }, publicUrl);
              })
              .catch((r2Err: unknown) => {
                const detail = r2Err instanceof Error ? r2Err.message : String(r2Err || '');
                console.error('R2 relay putObjectFromFile failed:', detail);
                try {
                  if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
                } catch {
                  // ignore
                }
                if (!res.headersSent) {
                  res.status(502).json({
                    error: detail
                      ? `Cloudflare R2 upload error: ${detail.slice(0, 140)}`
                      : 'Could not upload file to Cloudflare R2.',
                  });
                }
              });
          } else {
            finishUpload({ storage: 'local' });
          }
        } catch {
          cleanupTmp();
          res.status(500).json({ error: 'Could not finalize uploaded file.' });
        }
      });
    });
  });

  // Adaptive multi-quality renditions & smart compression status for a video
  app.get('/api/media/video/:fileId/qualities', rateLimit(120), async (req, res) => {
    const fileId = String(req.params.fileId || '');
    if (!isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid video identifier.' });
      return;
    }

    // Self-heal manifest entry from R2 if Render restarted
    if (!manifest[fileId] && R2_CONFIGURED) {
      const found = await r2Storage.findObjectByFileId('video', fileId);
      if (found) {
        manifest[fileId] = {
          fileId,
          kind: 'video',
          ext: found.ext,
          mimeType: found.contentType,
          sizeBytes: found.sizeBytes,
          originalName: `${fileId}.${found.ext}`,
          ownerUid: 'recovered',
          createdAt: found.lastModified || new Date().toISOString(),
          storage: 'r2',
          objectKey: found.objectKey,
          publicUrl: r2Storage.getPublicUrl(found.objectKey) || undefined,
        };
        saveManifestAtomic();
      }
    }

    const retryFailed = req.query.retry === '1';
    const meta = await videoOptimizer.getQualities(fileId, true, retryFailed);
    if (!meta) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    res.setHeader('Cache-Control', meta.status === 'ready' ? 'public, max-age=300' : 'no-store');
    res.json({
      fileId: meta.fileId,
      status: meta.status,
      originalSizeBytes: meta.originalSizeBytes,
      optimizedSizeBytes: meta.optimizedSizeBytes,
      savedPct: meta.savedPct,
      sourceWidth: meta.sourceWidth,
      sourceHeight: meta.sourceHeight,
      sources: meta.renditions.map((r) => ({
        label: r.label,
        height: r.height,
        src:
          (r.objectKey && R2_CONFIGURED ? r2Storage.getPublicUrl(r.objectKey) : null) ||
          r.src ||
          `/api/media/video/${encodeURIComponent(fileId)}/q/${r.height}`,
        sizeBytes: r.sizeBytes,
      })),
    });
  });

  app.post('/api/media/video/:fileId/optimize', rateLimit(20), async (req, res) => {
    const fileId = String(req.params.fileId || '');
    if (!isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid video identifier.' });
      return;
    }
    const sa = verifySuperAdminToken(req.headers.authorization);
    let user: VerifiedUser | null = null;
    if (!sa) {
      try {
        user = await verifyFirebaseIdToken(req.headers.authorization);
      } catch {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
    }
    const entry = manifest[fileId];
    if (!entry || entry.kind !== 'video') {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    if (!sa && user && entry.ownerUid !== user.uid && !user.isAdmin) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    const started = videoOptimizer.enqueue(fileId);
    res.json({ ok: true, queued: started });
  });

  app.get('/api/media/video/:fileId/q/:height', async (req, res) => {
    const fileId = String(req.params.fileId || '');
    const height = Number(req.params.height || 0);
    if (!isSafeFileId(fileId) || ![144, 240, 360, 480, 720, 1080].includes(height)) {
      res.status(400).json({ error: 'Invalid rendition identifier.' });
      return;
    }
    const target = await videoOptimizer.getRenditionObject(fileId, height);
    if (!target) {
      res.status(404).json({ error: 'Quality rendition not ready yet.' });
      return;
    }
    if (target.publicUrl && /^https?:\/\//i.test(target.publicUrl)) {
      res.redirect(302, target.publicUrl);
      return;
    }
    if (target.objectKey && R2_CONFIGURED) {
      void r2Storage
        .createPresignedReadUrl({ objectKey: target.objectKey, expiresInSec: 3600 })
        .then((signedUrl) => res.redirect(302, signedUrl))
        .catch(() => {
          if (!res.headersSent) res.status(502).json({ error: 'Could not stream rendition from R2.' });
        });
      return;
    }
    if (target.localPath && fs.existsSync(target.localPath)) {
      const stat = fs.statSync(target.localPath);
      const total = stat.size;
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2]
          ? Math.min(total - 1, Number(match[2]))
          : Math.min(total - 1, start + 4 * 1024 * 1024 - 1);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(target.localPath, { start, end }).pipe(res);
        return;
      }
      res.setHeader('Content-Length', String(total));
      fs.createReadStream(target.localPath).pipe(res);
      return;
    }
    res.status(404).json({ error: 'Rendition file missing.' });
  });

  // Stream video/image/subtitle with full HTTP 206 Range support & optional attachment download
  app.get('/api/media/:kind/:fileId', async (req, res) => {
    const kind = String(req.params.kind || '') as MediaKind;
    const fileId = String(req.params.fileId || '');

    if (!VALID_KINDS.has(kind) || !isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid media identifier.' });
      return;
    }

    let entry = manifest[fileId];

    // Self-heal if Render restarted and cleared ephemeral local manifest.json,
    // while the actual file is safely stored in Cloudflare R2.
    if ((!entry || entry.kind !== kind) && R2_CONFIGURED) {
      const cacheKey = `${kind}:${fileId}`;
      const missedAt = missingR2Cache.get(cacheKey) || 0;
      if (Date.now() - missedAt > 30_000) {
        const found = await r2Storage.findObjectByFileId(kind, fileId);
        if (found) {
          const publicUrl = r2Storage.getPublicUrl(found.objectKey) || undefined;
          entry = {
            fileId,
            kind,
            ext: found.ext,
            mimeType: found.contentType,
            sizeBytes: found.sizeBytes,
            originalName: `${fileId}.${found.ext}`,
            ownerUid: 'recovered',
            createdAt: found.lastModified || new Date().toISOString(),
            storage: 'r2',
            objectKey: found.objectKey,
            publicUrl,
          };
          manifest[fileId] = entry;
          saveManifestAtomic();
          missingR2Cache.delete(cacheKey);
        } else {
          missingR2Cache.set(cacheKey, Date.now());
        }
      }
    }

    if (!entry || entry.kind !== kind) {
      res.status(404).json({ error: 'Media file not found.' });
      return;
    }

    const wantsDownload = req.query.download === '1';

    if (entry.storage === 'r2' && entry.objectKey) {
      const resolvedPublicUrl = (R2_CONFIGURED ? r2Storage.getPublicUrl(entry.objectKey) : null) || entry.publicUrl;
      if (!wantsDownload && resolvedPublicUrl && /^https?:\/\//i.test(resolvedPublicUrl)) {
        res.redirect(302, resolvedPublicUrl);
        return;
      }
      if (!R2_CONFIGURED) {
        res.status(503).json({ error: 'Cloudflare R2 is not configured.' });
        return;
      }
      const requestedName = String(req.query.filename || entry.originalName || fileId);
      const safeName = wantsDownload ? sanitizeDownloadFilename(requestedName, entry.ext) : undefined;
      void r2Storage
        .createPresignedReadUrl({
          objectKey: entry.objectKey,
          downloadFilename: safeName,
          expiresInSec: 3600,
        })
        .then((signedUrl) => {
          res.redirect(302, signedUrl);
        })
        .catch(() => {
          if (!res.headersSent) res.status(502).json({ error: 'Could not stream file from Cloudflare R2.' });
        });
      return;
    }

    const filePath = resolveConfinedPath(kind, `${entry.fileId}.${entry.ext}`);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Stored file missing.' });
      return;
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;

    res.setHeader('Content-Type', entry.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (kind === 'subtitle') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }

    if (wantsDownload) {
      const requestedName = String(req.query.filename || entry.originalName || fileId);
      const safeName = sanitizeDownloadFilename(requestedName, entry.ext);
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }

    const range = req.headers.range;
    if (range && kind === 'video' && !wantsDownload) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2]
        ? Math.min(total - 1, Number(match[2]))
        : Math.min(total - 1, start + 4 * 1024 * 1024 - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(chunkSize));
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', String(total));
    fs.createReadStream(filePath).pipe(res);
  });

  // Delete an uploaded file (strictly owner, Firebase admin, or Super Admin OTP session)
  app.delete('/api/storage/:kind/:fileId', rateLimit(40), async (req, res) => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    let user: VerifiedUser | null = null;
    if (!sa) {
      try {
        user = await verifyFirebaseIdToken(req.headers.authorization);
      } catch (err) {
        res.status(401).json({ error: err instanceof Error ? err.message : 'Unauthorized' });
        return;
      }
    }

    const kind = String(req.params.kind || '') as MediaKind;
    const fileId = String(req.params.fileId || '');
    if (!VALID_KINDS.has(kind) || !isSafeFileId(fileId)) {
      res.status(400).json({ error: 'Invalid media identifier.' });
      return;
    }

    const entry = manifest[fileId];
    if (!entry || entry.kind !== kind) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }

    const allowed = Boolean(sa) || Boolean(user && (entry.ownerUid === user.uid || user.isAdmin));
    if (!allowed) {
      res.status(403).json({ error: 'You do not have permission to delete this file.' });
      return;
    }

    const filePath = resolveConfinedPath(kind, `${entry.fileId}.${entry.ext}`);
    try {
      if (entry.storage === 'r2' && entry.objectKey && R2_CONFIGURED) {
        await r2Storage.deleteObject(entry.objectKey).catch(() => {});
      }
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
      delete manifest[fileId];
      saveManifestAtomic();
      if (sa || user?.isAdmin) {
        adminSub.appendAudit({
          actorId: sa ? 'primary-super-admin' : user!.uid,
          actorRole: sa ? 'super_admin' : 'admin',
          actorLabel: sa ? `Super Admin (${sa.phoneMasked})` : user!.email || user!.uid,
          action: 'storage_file_deleted',
          targetType: kind,
          targetId: fileId,
          previousValue: entry.originalName || fileId,
          newValue: 'deleted',
          ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local',
          status: 'success',
        });
      }
      res.json({ deleted: true, fileId });
    } catch {
      res.status(500).json({ error: 'Failed to delete stored file.' });
    }
  });

  let getLiveRoomStats = (): Record<string, { viewersCount: number; hostOnline: boolean; broadcasting: boolean; mode: string }> => ({});
  let forceEndLiveStream = (_streamId: string): boolean => false;

  app.get('/api/live/active-stats', (_req, res) => {
    res.json({ rooms: getLiveRoomStats() });
  });

  // Super Admin / Admin instant live stream takedown (works with Mobile OTP or Firebase Admin)
  app.post('/api/admin/live/force-end/:streamId', rateLimit(40), async (req, res) => {
    const sa = verifySuperAdminToken(req.headers.authorization);
    let user: VerifiedUser | null = null;
    if (!sa) {
      try {
        user = await verifyFirebaseIdToken(req.headers.authorization);
      } catch {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      if (!user.isAdmin) {
        res.status(403).json({ error: 'Admin access required.' });
        return;
      }
    }
    const streamId = String(req.params.streamId || '').trim();
    if (!/^[a-zA-Z0-9_-]{2,128}$/.test(streamId)) {
      res.status(400).json({ error: 'Invalid stream id.' });
      return;
    }
    const killedWs = forceEndLiveStream(streamId);
    res.json({ ok: true, streamId, killedWs });
  });

  // Super Admin / Admin 1-click Cloudflare R2 CORS & speed diagnostic presign URL
  app.post('/api/storage/r2/diag-presign', rateLimit(20), async (req, res) => {
    if (!R2_CONFIGURED) {
      res.status(200).json({ r2Configured: false, error: 'Cloudflare R2 env vars are not set.' });
      return;
    }
    const sa = verifySuperAdminToken(req.headers.authorization);
    if (!sa) {
      try {
        const user = await verifyFirebaseIdToken(req.headers.authorization);
        if (!user.isAdmin) {
          res.status(403).json({ error: 'Admin access required.', r2Configured: true });
          return;
        }
      } catch {
        res.status(401).json({ error: 'Unauthorized', r2Configured: true });
        return;
      }
    }
    try {
      const key = `_diag/cors-check-${Date.now()}.txt`;
      const uploadUrl = await r2Storage.createPresignedUploadUrl({
        objectKey: key,
        mimeType: 'text/plain',
        sizeBytes: 32,
        expiresInSec: 120,
      });
      res.json({ r2Configured: true, uploadUrl, key });
    } catch {
      res.status(502).json({ r2Configured: true, error: 'Could not generate R2 diagnostic presign URL.' });
    }
  });

  // Reverse proxy for Firebase Auth handler & config so custom authDomain (www.twingbox.com) works cleanly without redirect loops
  if (FIREBASE_PROJECT_ID && /^[a-z0-9-]+$/.test(FIREBASE_PROJECT_ID)) {
    const firebaseAuthOrigin = `https://${FIREBASE_PROJECT_ID}.firebaseapp.com`;
    const ALLOWED_PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS']);
    const FORWARD_REQ_HEADERS = ['accept', 'accept-language', 'content-type', 'cookie', 'user-agent', 'referer', 'origin'];
    const SKIP_RES_HEADERS = new Set([
      'content-encoding',
      'transfer-encoding',
      'content-length',
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'upgrade',
      'set-cookie',
    ]);

    app.all(/^\/__\/(?:auth|firebase)\//, async (req, res) => {
      if (!ALLOWED_PROXY_METHODS.has(req.method)) {
        res.status(405).end();
        return;
      }
      const rawUrl = String(req.originalUrl || req.url || '');
      if (!rawUrl.startsWith('/__/') || rawUrl.includes('..')) {
        res.status(400).end();
        return;
      }
      try {
        const targetUrl = new URL(rawUrl, firebaseAuthOrigin);
        if (targetUrl.origin !== firebaseAuthOrigin) {
          res.status(400).end();
          return;
        }
        const headers: Record<string, string> = {};
        for (const h of FORWARD_REQ_HEADERS) {
          const val = req.headers[h];
          if (typeof val === 'string' && val) headers[h] = val;
        }
        const init: RequestInit = {
          method: req.method,
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        };
        if (req.method === 'POST') {
          const MAX_AUTH_PROXY_BYTES = 1024 * 1024;
          let totalBytes = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_AUTH_PROXY_BYTES) {
              res.status(413).send('Payload too large.');
              return;
            }
            chunks.push(buf);
          }
          if (chunks.length > 0) {
            init.body = Buffer.concat(chunks);
          }
        }
        const upstream = await fetch(targetUrl.toString(), init);
        res.status(upstream.status);
        upstream.headers.forEach((value, key) => {
          if (!SKIP_RES_HEADERS.has(key.toLowerCase())) {
            res.setHeader(key, value);
          }
        });
        const setCookies =
          typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
        if (setCookies.length > 0) {
          res.setHeader('set-cookie', setCookies);
        }
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.send(buf);
      } catch {
        if (!res.headersSent) {
          res.status(502).send('Authentication proxy error.');
        }
      }
    });
  }

  const seoSub = createSeoSubsystem({
    firebaseProjectId: FIREBASE_PROJECT_ID,
    firebaseDatabaseId: FIREBASE_DATABASE_ID,
    siteName: 'TWING BOX',
  });
  seoSub.registerRoutes(app);

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');
    const indexPath = path.resolve(distDir, 'index.html');
    const cachedIndexHtml = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : '';

    app.use(express.static(distDir, { index: false }));
    app.get('*', async (req, res) => {
      if (!cachedIndexHtml) {
        res.sendFile(indexPath);
        return;
      }
      try {
        const rendered = await seoSub.renderSsrHtml(req, cachedIndexHtml);
        res.type('html').send(rendered);
      } catch {
        res.sendFile(indexPath);
      }
    });
  }

  const httpServer = http.createServer(app);
  // Allow long-running video uploads & server relays without premature Node HTTP timeouts
  httpServer.timeout = 0;
  httpServer.requestTimeout = 0;
  httpServer.keepAliveTimeout = 120_000;
  httpServer.headersTimeout = 125_000;
  const liveServer = attachLiveStreamingServer(httpServer, {
    verifyToken: async (authHeader) => {
      const u = await verifyFirebaseIdToken(authHeader);
      return { uid: u.uid, isAdmin: u.isAdmin };
    },
    isHostVerified: (uid, isCallerAdmin) => {
      if (isCallerAdmin) return true;
      const controls = adminSub.getPlatformState().controls;
      if (!controls.liveEnabled || controls.emergencyLockdown || controls.temporaryShutdown) {
        return false;
      }
      const dirUser = adminSub.getUserRecord(uid);
      if (dirUser?.banned || dirUser?.suspended || dirUser?.liveDisabled) {
        return false;
      }
      // Allow verified channels from server directory (and admin-approved users)
      const found = adminSub.getChannelRecord(uid);
      if (found) {
        if (found.suspended || found.liveDisabled) return false;
        return Boolean(found.verified || found.ownerVerified);
      }
      // Require verified phone record as fallback if directory hasn't hydrated yet after restart
      return Boolean(verifiedPhones[uid]?.verified);
    },
  });
  getLiveRoomStats = liveServer.getRoomStats;
  forceEndLiveStream = liveServer.forceEndStream;

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `TWING BOX server listening on http://localhost:${PORT} (storage: ${
        R2_CONFIGURED ? `cloudflare-r2:${r2Storage.getBucketName()}` : UPLOAD_ROOT
      }, live-ws: /ws/live)`
    );
    if (R2_CONFIGURED) {
      void hydrateManifestFromR2();
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
