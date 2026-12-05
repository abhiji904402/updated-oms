import os from 'os';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import QRCode from 'qrcode';
import pino from 'pino';

// Types for WhatsApp State
export interface WAEngineState {
  connected: boolean;
  sessionState: 'disconnected' | 'connecting' | 'pairing' | 'connected';
  phoneNumber?: string;
  userName?: string;
  qrCode?: string | null;
  qrRaw?: string | null;
  qrExpiresAt?: number;
  pairingCode?: string | null;
  lastConnectedAt?: string;
  lastError?: string | null;
  alreadyLinkedOnOtherDevice?: boolean;
  cloudSynced?: boolean;
  isSocketHolder?: boolean;
  activePeerUrl?: string | null;
  instanceId?: string;
}

type ConnectionCallback = (phone?: string) => void;
const connectedListeners: ConnectionCallback[] = [];

export function registerOnConnectedListener(cb: ConnectionCallback) {
  connectedListeners.push(cb);
}

// Optional hooks injected by api/index.ts to mirror session/leader state into Firestore ('broomies-v2')
let firestoreCloudHooks: {
  saveSession?: (payload: any) => Promise<void>;
  loadSession?: () => Promise<any>;
  clearSession?: () => Promise<void>;
  saveLeader?: (payload: any) => Promise<void>;
  loadLeader?: () => Promise<any>;
} = {};

export function setWhatsAppCloudHooks(hooks: typeof firestoreCloudHooks) {
  firestoreCloudHooks = { ...firestoreCloudHooks, ...hooks };
}

const SELF_INSTANCE_ID = `wa-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const PRIMARY_PEER_URL = (process.env.WA_PRIMARY_PEER_URL || 'https://br-oms.ai.studio').replace(/\/+$/, '');

let socketInstance: any = null;
let startingPromise: Promise<WAEngineState> | null = null;
let shouldReconnect = true;
let reconnectTimer: NodeJS.Timeout | null = null;
let conflictRetryCount = 0;
let auth401RetryCount = 0;
let version405RetryCount = 0;
let socketGeneration = 0;
let autoReconnectHaltedByPhone = false;
let lastSocketActivityAt = 0;
const revokedMeIds = new Set<string>();

let activePeerUrl: string | null = null;
let isSelfPeerUrl = false;
let lastPeerProbeAt = 0;
let peerProbeInFlight: Promise<boolean> | null = null;
let triggeredPeerCloudBackupOnce = false;

const runtimeDataDir = path.join(os.tmpdir(), 'broomies-oms-data');
const sessionDir = path.join(runtimeDataDir, 'wa_session');
const backupCredsPath = path.join(runtimeDataDir, 'wa_session_backup.json');
const versionCachePath = path.join(runtimeDataDir, 'wa_version.json');
const CLOUD_SESSION_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_cloud_session.json';
const CLOUD_SESSION_ARCHIVE_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_cloud_session_archive.json';
const CLOUD_LEADER_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_live_leader.json';
const LEADER_TTL_MS = 60000;
const DEFAULT_WA_VERSION: [number, number, number] = [2, 3000, 1056665813];

let cloudBackupTimer: NodeJS.Timeout | null = null;
let lastFirestoreLeaderKey = '';
let lastBackedUpSessionDigest = '';

// In-memory engine state
const state: WAEngineState = {
  connected: false,
  sessionState: 'disconnected',
  qrCode: null,
  qrRaw: null,
  pairingCode: null,
  lastError: null,
  alreadyLinkedOnOtherDevice: false,
  cloudSynced: false,
  isSocketHolder: false,
  activePeerUrl: null,
  instanceId: SELF_INSTANCE_ID
};

export function getSelfInstanceId(): string {
  return SELF_INSTANCE_ID;
}

export function getActivePeerUrl(): string | null {
  return activePeerUrl;
}

function isSocketWsAlive(sock: any): boolean {
  if (!sock) return false;
  const ws = sock.ws;
  if (!ws) return true;
  if (ws.isClosed === true || ws.isClosing === true) return false;
  if (typeof ws.isOpen === 'boolean') return ws.isOpen;
  if (typeof ws.readyState === 'number') return ws.readyState === 1;
  return true;
}

export function isHoldingLiveSocket(): boolean {
  return Boolean(
    socketInstance &&
    state.connected &&
    !state.alreadyLinkedOnOtherDevice &&
    isSocketWsAlive(socketInstance)
  );
}

export function invalidateMirrorState(): void {
  if (!isHoldingLiveSocket()) {
    activePeerUrl = null;
    state.activePeerUrl = null;
    state.alreadyLinkedOnOtherDevice = false;
    state.connected = false;
    state.phoneNumber = undefined;
    state.sessionState = 'disconnected';
  }
}

// Validate whether a Baileys creds object represents a genuinely paired Multi-Device link.
// IMPORTANT: Baileys v7 QR pairing populates `me.id` + `account` + `signalIdentities` while
// leaving `registered: false` (only phone pairing-code sets `registered: true`).
export function isValidPairedCreds(rawParsed: any): boolean {
  if (!rawParsed || typeof rawParsed !== 'object') return false;
  const creds = rawParsed?.creds && typeof rawParsed.creds === 'object' ? rawParsed.creds : rawParsed;
  const meId = creds?.me?.id;
  if (!meId || typeof meId !== 'string' || meId.length < 5) return false;
  const hasPairedProof =
    creds?.registered === true ||
    Boolean(creds?.account) ||
    (Array.isArray(creds?.signalIdentities) && creds.signalIdentities.length > 0) ||
    Boolean(creds?.lastAccountSyncTimestamp);
  return Boolean(hasPairedProof);
}

// Extract saved phone & name from creds.json when genuinely paired
export function extractIdentityFromCreds(): { phoneNumber?: string; userName?: string; registered?: boolean } {
  try {
    const candidates = [
      path.join(sessionDir, 'creds.json'),
      backupCredsPath
    ];
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf-8');
        if (raw && raw.length > 100) {
          const parsed = JSON.parse(raw);
          if (isValidPairedCreds(parsed)) {
            const creds = parsed?.creds && typeof parsed.creds === 'object' ? parsed.creds : parsed;
            const me = creds?.me;
            const cleanPhone = String(me.id).split(':')[0].replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
            if (cleanPhone) {
              return {
                phoneNumber: `+${cleanPhone}`,
                userName: me.name || 'Broomies Bakery',
                registered: true
              };
            }
          }
        }
      }
    }
  } catch {}
  return {};
}

// Publish live leader lease when this container holds the active Baileys socket
export async function publishLeaderLease(active: boolean): Promise<void> {
  try {
    const payload = active
      ? {
          instanceId: SELF_INSTANCE_ID,
          connected: true,
          phoneNumber: state.phoneNumber || '',
          userName: state.userName || 'Broomies Bakery',
          updatedAt: Date.now()
        }
      : {
          instanceId: SELF_INSTANCE_ID,
          connected: false,
          phoneNumber: '',
          updatedAt: Date.now()
        };

    await fetch(CLOUD_LEADER_URL, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});

    // Only write leader lease to Firestore when leadership state/identity changes (avoids 4,320+ daily Firestore writes)
    const leaderKey = `${payload.instanceId}|${payload.connected}|${payload.phoneNumber || ''}`;
    if (firestoreCloudHooks.saveLeader && leaderKey !== lastFirestoreLeaderKey) {
      lastFirestoreLeaderKey = leaderKey;
      await firestoreCloudHooks.saveLeader(payload).catch(() => {});
    }
  } catch {}
}

// Probe external live deployment peer (e.g. https://br-oms.ai.studio) or Cloud Leader lease
export async function syncPeerAndCloudState(force = false): Promise<boolean> {
  // Never override if THIS container already holds the active Baileys socket
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
    state.isSocketHolder = true;
    activePeerUrl = null;
    state.activePeerUrl = null;
    return false;
  }

  const now = Date.now();
  if (!force && now - lastPeerProbeAt < 5000 && (state.alreadyLinkedOnOtherDevice || isSelfPeerUrl)) {
    return Boolean(state.alreadyLinkedOnOtherDevice && state.connected);
  }

  if (peerProbeInFlight) {
    return peerProbeInFlight;
  }

  peerProbeInFlight = (async () => {
    lastPeerProbeAt = Date.now();

    // 1. Probe primary peer URL ONLY accepting a node that genuinely holds the live socket (isSocketHolder === true)
    if (!isSelfPeerUrl && PRIMARY_PEER_URL) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        const res = await fetch(`${PRIMARY_PEER_URL}/api/whatsapp/status?peerProbe=1`, {
          method: 'GET',
          headers: {
            'x-wa-peer-probe': '1',
            'x-wa-probe-instance': SELF_INSTANCE_ID
          },
          signal: controller.signal
        }).finally(() => clearTimeout(timer));

        if (res.ok) {
          const data: any = await res.json();
          if (data?.instanceId && data.instanceId === SELF_INSTANCE_ID) {
            isSelfPeerUrl = true;
          } else if (
            data?.connected === true &&
            Boolean(data?.phoneNumber) &&
            data?.isSocketHolder === true &&
            data?.alreadyLinkedOnOtherDevice !== true
          ) {
            activePeerUrl = PRIMARY_PEER_URL;
            state.connected = true;
            state.alreadyLinkedOnOtherDevice = true;
            state.isSocketHolder = false;
            state.activePeerUrl = PRIMARY_PEER_URL;
            state.sessionState = 'connected';
            state.phoneNumber = String(data.phoneNumber).startsWith('+')
              ? String(data.phoneNumber)
              : `+${String(data.phoneNumber).replace(/[^0-9]/g, '')}`;
            state.userName = data.userName || data.businessName || 'Broomies Bakery';
            state.cloudSynced = true;
            state.lastConnectedAt = data.lastSync || state.lastConnectedAt || new Date().toISOString();
            state.lastError = null;
            state.qrCode = null;
            state.qrRaw = null;

            if (!triggeredPeerCloudBackupOnce) {
              triggeredPeerCloudBackupOnce = true;
              (async () => {
                try {
                  const cloudCheck = await fetch(`${CLOUD_SESSION_URL}?shallow=true`);
                  const cloudVal = cloudCheck.ok ? await cloudCheck.json() : null;
                  if (!cloudVal) {
                    await fetch(`${PRIMARY_PEER_URL}/api/whatsapp/sync-cloud`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', 'x-wa-peer-probe': '1' },
                      body: JSON.stringify({ action: 'backup' })
                    }).catch(() => {});
                  }
                } catch {}
              })();
            }

            return true;
          }
        }
      } catch {}
    }

    // 2. Check Cloud Leader heartbeat in RTDB / Firestore (multi-replica safe via Firebase Cloud Outbox Command Bus)
    try {
      let leader: any = null;
      const leaderRes = await fetch(CLOUD_LEADER_URL).catch(() => null);
      if (leaderRes && leaderRes.ok) {
        leader = await leaderRes.json().catch(() => null);
      }
      if (!leader && firestoreCloudHooks.loadLeader) {
        leader = await firestoreCloudHooks.loadLeader().catch(() => null);
      }
      if (
        leader &&
        leader.connected === true &&
        leader.phoneNumber &&
        leader.instanceId &&
        leader.instanceId !== SELF_INSTANCE_ID &&
        Date.now() - Number(leader.updatedAt || 0) < LEADER_TTL_MS
      ) {
        activePeerUrl = null;
        state.activePeerUrl = null;
        state.connected = true;
        state.alreadyLinkedOnOtherDevice = true;
        state.isSocketHolder = false;
        state.sessionState = 'connected';
        state.phoneNumber = leader.phoneNumber;
        state.userName = leader.userName || 'Broomies Bakery';
        state.cloudSynced = true;
        state.lastError = null;
        state.qrCode = null;
        state.qrRaw = null;
        return true;
      }
    } catch {}

    // If neither peer socket-holder nor fresh cloud leader is active, clear mirror flags immediately
    if (state.alreadyLinkedOnOtherDevice && !socketInstance) {
      activePeerUrl = null;
      state.activePeerUrl = null;
      state.alreadyLinkedOnOtherDevice = false;
      state.connected = false;
      state.phoneNumber = undefined;
      state.sessionState = 'disconnected';
    }

    return false;
  })().finally(() => {
    peerProbeInFlight = null;
  });

  return peerProbeInFlight;
}

// Backup paired session files cleanly (gzip-compressed so ALL Signal keys + lid-mappings fit well under 450 KB)
export async function backupSessionToCloud(allowWhenReconnecting = false, allowDiskSeedWhenEmpty = false): Promise<void> {
  try {
    if (!fs.existsSync(sessionDir)) return;
    if (state.alreadyLinkedOnOtherDevice && !allowDiskSeedWhenEmpty) return;
    if (!allowWhenReconnecting && !allowDiskSeedWhenEmpty && (!state.connected || !socketInstance)) {
      return;
    }

    const credsFilePath = path.join(sessionDir, 'creds.json');
    if (!fs.existsSync(credsFilePath)) return;
    const credsRaw = fs.readFileSync(credsFilePath, 'utf-8');
    let parsedCreds: any = null;
    try {
      parsedCreds = JSON.parse(credsRaw);
    } catch {
      return;
    }
    // CRITICAL: Never overwrite valid Cloud Backup with an unpaired creds.json!
    if (!isValidPairedCreds(parsedCreds)) {
      return;
    }

    const fileNames = fs.readdirSync(sessionDir);
    const prioritized = [...fileNames]
      .filter((n) => n.endsWith('.json') && !n.startsWith('tctoken-'))
      .sort((a, b) => {
        if (a === 'creds.json') return -1;
        if (b === 'creds.json') return 1;
        if (a.startsWith('app-state-sync-') && !b.startsWith('app-state-sync-')) return -1;
        if (!a.startsWith('app-state-sync-') && b.startsWith('app-state-sync-')) return 1;
        if (a.startsWith('session-') && !b.startsWith('session-')) return -1;
        if (!a.startsWith('session-') && b.startsWith('session-')) return 1;
        if (a.startsWith('sender-key-') && !b.startsWith('sender-key-')) return -1;
        if (!a.startsWith('sender-key-') && b.startsWith('sender-key-')) return 1;
        if (a.startsWith('device-list-') && !b.startsWith('device-list-')) return -1;
        if (!a.startsWith('device-list-') && b.startsWith('device-list-')) return 1;
        if (a.startsWith('lid-mapping-') && !b.startsWith('lid-mapping-')) return -1;
        if (!a.startsWith('lid-mapping-') && b.startsWith('lid-mapping-')) return 1;
        return a.localeCompare(b);
      });

    const collectFiles = (maxLidMappings: number, maxPreKeys: number) => {
      const collected: { name: string; content: string }[] = [];
      let lidCount = 0;
      let preKeyCount = 0;
      for (const name of prioritized) {
        if (name.startsWith('lid-mapping-')) {
          if (lidCount >= maxLidMappings) continue;
          lidCount++;
        }
        if (name.startsWith('pre-key-')) {
          if (preKeyCount >= maxPreKeys) continue;
          preKeyCount++;
        }
        try {
          const content = fs.readFileSync(path.join(sessionDir, name), 'utf-8');
          if (content && content.length > 5) {
            collected.push({ name, content });
          }
        } catch {}
      }
      return collected;
    };

    let files = collectFiles(1500, 200);
    if (files.length === 0) return;

    let compressedFilesBase64 = zlib.gzipSync(JSON.stringify(files), { level: 6 }).toString('base64');
    if (compressedFilesBase64.length > 720000) {
      files = collectFiles(400, 120);
      compressedFilesBase64 = zlib.gzipSync(JSON.stringify(files), { level: 6 }).toString('base64');
    }
    if (compressedFilesBase64.length > 720000) {
      files = collectFiles(100, 60);
      compressedFilesBase64 = zlib.gzipSync(JSON.stringify(files), { level: 6 }).toString('base64');
    }

    const digest = `${parsedCreds.me.id}|${files.length}|${compressedFilesBase64.length}|${compressedFilesBase64.slice(0, 64)}|${compressedFilesBase64.slice(-64)}`;
    if (!allowDiskSeedWhenEmpty && digest === lastBackedUpSessionDigest) {
      state.cloudSynced = true;
      return;
    }

    const cleanPhone = String(parsedCreds.me.id).split(':')[0].replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
    // Never overwrite a valid Cloud Backup with an older/unverified mirror disk cache
    const payload = {
      format: 'gzip-v1',
      compressedFilesBase64,
      fileCount: files.length,
      meId: parsedCreds.me.id,
      phoneNumber: state.phoneNumber || (cleanPhone ? `+${cleanPhone}` : undefined),
      userName: state.userName || parsedCreds.me?.name || 'Broomies Bakery',
      connected: true,
      registered: true,
      updatedAt: Date.now()
    };

    const jsonBody = JSON.stringify(payload);
    await Promise.allSettled([
      fetch(CLOUD_SESSION_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: jsonBody
      }),
      fetch(CLOUD_SESSION_ARCHIVE_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: jsonBody
      }),
      firestoreCloudHooks.saveSession ? firestoreCloudHooks.saveSession(payload) : Promise.resolve()
    ]);

    lastBackedUpSessionDigest = digest;
    state.cloudSynced = true;
  } catch (err) {
    console.error('Failed backing up WA session to cloud:', err);
  }
}

// Bootstrap Cloud Backup ONLY from a verified live socket (never upload unverified/stale disk creds from a mirror node)
export async function ensureCloudBackupFromDiskIfEmpty(): Promise<void> {
  try {
    if (!isHoldingLiveSocket()) return;
    const cloudCheck = await fetch(`${CLOUD_SESSION_URL}?shallow=true`).catch(() => null);
    const cloudVal = cloudCheck && cloudCheck.ok ? await cloudCheck.json().catch(() => null) : null;
    if (!cloudVal) {
      await backupSessionToCloud(true, false);
    }
  } catch {}
}

// Debounced cloud backup
export function scheduleCloudBackup(): void {
  if (cloudBackupTimer) clearTimeout(cloudBackupTimer);
  cloudBackupTimer = setTimeout(() => {
    backupSessionToCloud().catch(() => {});
  }, 2000);
}

// Periodic cloud backup + leader lease heartbeat + overnight dead-socket watchdog every 20s
setInterval(() => {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
    if (!isSocketWsAlive(socketInstance)) {
      console.warn('⚠️ [WhatsApp Watchdog] Underlying WebSocket closed (idle/sleep). Reconnecting cleanly without logging out...');
      cleanupExistingSocket();
      state.connected = false;
      state.sessionState = 'connecting';
      if (shouldReconnect && !autoReconnectHaltedByPhone) {
        startWhatsAppEngine(false).catch(() => {});
      }
      return;
    }
    publishLeaderLease(true).catch(() => {});
  }
}, 20000);

setInterval(() => {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice && isSocketWsAlive(socketInstance)) {
    backupSessionToCloud().catch(() => {});
  }
}, 5 * 60 * 1000);

// Auto-patch whatsapp-rust-bridge exports if present
export function ensureWhatsappRustBridgePatch(): void {
  try {
    const pkgPath = path.join(process.cwd(), 'node_modules', 'whatsapp-rust-bridge', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const raw = fs.readFileSync(pkgPath, 'utf-8');
      const json = JSON.parse(raw);
      let changed = false;
      if (!json.main) {
        json.main = './dist/index.js';
        changed = true;
      }
      if (!json.module) {
        json.module = './dist/index.js';
        changed = true;
      }
      if (json.exports && json.exports['.']) {
        if (!json.exports['.'].require) {
          json.exports['.'].require = './dist/index.js';
          changed = true;
        }
        if (!json.exports['.'].default) {
          json.exports['.'].default = './dist/index.js';
          changed = true;
        }
      }
      if (changed) {
        fs.writeFileSync(pkgPath, JSON.stringify(json, null, 2), 'utf-8');
      }
    }
  } catch {}
}
ensureWhatsappRustBridgePatch();

function unpackBackupFiles(data: any): { name: string; content: string }[] | null {
  if (!data || typeof data !== 'object') return null;
  if (data.format === 'gzip-v1' && typeof data.compressedFilesBase64 === 'string') {
    try {
      const buf = Buffer.from(data.compressedFilesBase64, 'base64');
      const jsonStr = zlib.gunzipSync(buf).toString('utf-8');
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      return null;
    }
  }
  if (Array.isArray(data.files) && data.files.length > 0) {
    return data.files;
  }
  return null;
}

function extractCredsMeId(parsed: any): string | null {
  const creds = parsed?.creds && typeof parsed.creds === 'object' ? parsed.creds : parsed;
  return typeof creds?.me?.id === 'string' && creds.me.id ? creds.me.id : null;
}

function getCurrentLocalMeId(): string | null {
  try {
    const p = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(p)) {
      return extractCredsMeId(JSON.parse(fs.readFileSync(p, 'utf-8')));
    }
  } catch {}
  return null;
}

function isValidBackupPayload(data: any): boolean {
  const files = unpackBackupFiles(data);
  if (!files || files.length === 0) return false;
  const credsFile = files.find((f: any) => f?.name === 'creds.json');
  if (!credsFile?.content) return false;
  try {
    const parsed = JSON.parse(credsFile.content);
    if (!isValidPairedCreds(parsed)) return false;
    const meId = extractCredsMeId(parsed);
    if (meId && revokedMeIds.has(meId)) return false;
    return true;
  } catch {
    return false;
  }
}

async function clearCloudIfMatchingMeId(targetMeId: string | null): Promise<void> {
  if (!targetMeId) return;
  try {
    const res = await fetch(CLOUD_SESSION_URL).catch(() => null);
    if (res && res.ok) {
      const cloudData: any = await res.json().catch(() => null);
      const files = unpackBackupFiles(cloudData);
      const cf = files?.find((f: any) => f?.name === 'creds.json');
      const cloudMeId = cloudData?.meId || (cf?.content ? extractCredsMeId(JSON.parse(cf.content)) : null);
      if (cloudMeId && cloudMeId === targetMeId) {
        await Promise.allSettled([
          fetch(CLOUD_SESSION_URL, { method: 'DELETE' }),
          fetch(CLOUD_SESSION_ARCHIVE_URL, { method: 'DELETE' }),
          firestoreCloudHooks.clearSession ? firestoreCloudHooks.clearSession() : Promise.resolve()
        ]);
      }
    }
  } catch {}
}

// Restore verified paired session from Firebase RTDB, Firestore, or Immutable Cloud Archive
export async function restoreSessionFromCloud(): Promise<boolean> {
  try {
    let data: any = null;
    const res = await fetch(CLOUD_SESSION_URL).catch(() => null);
    if (res && res.ok) {
      const candidate = await res.json().catch(() => null);
      if (isValidBackupPayload(candidate)) data = candidate;
    }
    if (!data && firestoreCloudHooks.loadSession) {
      const candidate = await firestoreCloudHooks.loadSession().catch(() => null);
      if (isValidBackupPayload(candidate)) data = candidate;
    }
    if (!data) {
      const archRes = await fetch(CLOUD_SESSION_ARCHIVE_URL).catch(() => null);
      if (archRes && archRes.ok) {
        const candidate = await archRes.json().catch(() => null);
        if (isValidBackupPayload(candidate)) data = candidate;
      }
    }
    const unpackedFiles = unpackBackupFiles(data);
    if (!data || !unpackedFiles) return false;

    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }

    let hasCreds = false;
    for (const item of unpackedFiles) {
      if (item && item.name && item.content) {
        const safeName = path.basename(String(item.name));
        fs.writeFileSync(path.join(sessionDir, safeName), item.content, 'utf-8');
        if (safeName === 'creds.json') {
          hasCreds = true;
          try {
            fs.writeFileSync(backupCredsPath, item.content, 'utf-8');
          } catch {}
        }
      }
    }

    if (hasCreds) {
      state.cloudSynced = true;
      autoReconnectHaltedByPhone = false;
      const id = extractIdentityFromCreds();
      if (id.phoneNumber) state.phoneNumber = id.phoneNumber;
      if (id.userName) state.userName = id.userName;
    }

    return hasCreds;
  } catch (err) {
    console.error('Failed restoring WA session from cloud:', err);
    return false;
  }
}

// Restore backup creds if missing on disk
export function restoreBackupCreds(): boolean {
  try {
    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }
    const credsPath = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(credsPath) && fs.statSync(credsPath).size > 200) {
      const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
      if (isValidPairedCreds(parsed)) {
        const id = extractIdentityFromCreds();
        if (id.phoneNumber && !state.phoneNumber) state.phoneNumber = id.phoneNumber;
        if (id.userName && !state.userName) state.userName = id.userName;
        return true;
      }
    }

    if (fs.existsSync(backupCredsPath)) {
      const raw = fs.readFileSync(backupCredsPath, 'utf-8');
      if (raw && raw.length > 200) {
        const parsed = JSON.parse(raw);
        if (isValidPairedCreds(parsed)) {
          fs.writeFileSync(credsPath, raw, 'utf-8');
          const id = extractIdentityFromCreds();
          if (id.phoneNumber) state.phoneNumber = id.phoneNumber;
          if (id.userName) state.userName = id.userName;
          return true;
        }
      }
    }
  } catch (err) {
    console.error('Failed to restore backup WA creds:', err);
  }
  return false;
}

// Backup session creds to local disk & Cloud
export function backupCreds(): void {
  try {
    const credsPath = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(credsPath)) {
      const raw = fs.readFileSync(credsPath, 'utf-8');
      if (raw && raw.length > 200) {
        const parsed = JSON.parse(raw);
        if (isValidPairedCreds(parsed)) {
          const backupDir = path.dirname(backupCredsPath);
          if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
          fs.writeFileSync(backupCredsPath, raw, 'utf-8');
        }
      }
    }
  } catch (err) {
    console.error('Failed to backup WA creds locally:', err);
  }
  scheduleCloudBackup();
}

// Check if valid PAIRED credentials exist on disk or backup
export function hasExistingSession(): boolean {
  try {
    const credsPath = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(credsPath)) {
      const stat = fs.statSync(credsPath);
      if (stat.size > 200) {
        const content = fs.readFileSync(credsPath, 'utf-8');
        const parsed = JSON.parse(content);
        if (isValidPairedCreds(parsed)) return true;
      }
    }
    if (fs.existsSync(backupCredsPath)) {
      const raw = fs.readFileSync(backupCredsPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (isValidPairedCreds(parsed)) {
        return restoreBackupCreds();
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isAutoReconnectHalted(): boolean {
  return autoReconnectHaltedByPhone;
}

function cleanupExistingSocket() {
  if (socketInstance) {
    try {
      socketInstance.ev?.removeAllListeners?.('connection.update');
      socketInstance.ev?.removeAllListeners?.('creds.update');
    } catch {}
    try {
      socketInstance.end?.(new Error('Cleaning up previous socket'));
    } catch {}
    socketInstance = null;
  }
  state.isSocketHolder = false;
}

async function wipeCloudCredentials(): Promise<void> {
  try {
    await Promise.allSettled([
      fetch(CLOUD_SESSION_URL, { method: 'DELETE' }),
      fetch(CLOUD_SESSION_ARCHIVE_URL, { method: 'DELETE' }),
      fetch(CLOUD_LEADER_URL, { method: 'DELETE' }),
      firestoreCloudHooks.clearSession ? firestoreCloudHooks.clearSession() : Promise.resolve()
    ]);
  } catch {}
}

// IMPORTANT: Never delete cloud credentials on transient 401/440 errors!
// Cloud credentials are ONLY deleted when includeCloud === true (explicit user Unlink button).
function wipeDeadCredentials(includeCloud = false) {
  try {
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  } catch {}
  try {
    if (fs.existsSync(backupCredsPath)) {
      fs.unlinkSync(backupCredsPath);
    }
  } catch {}

  if (includeCloud) {
    wipeCloudCredentials().catch(() => {});
  }
}

// Get current live state (self-heals stale half-open sockets after container sleep)
export function getEngineState(): WAEngineState {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice && !isSocketWsAlive(socketInstance)) {
    cleanupExistingSocket();
    state.connected = false;
    state.sessionState = hasExistingSession() ? 'connecting' : 'disconnected';
    if (shouldReconnect && !autoReconnectHaltedByPhone && !startingPromise) {
      startWhatsAppEngine(false).catch(() => {});
    }
  }
  if (!state.phoneNumber && hasExistingSession()) {
    const id = extractIdentityFromCreds();
    if (id.phoneNumber) {
      state.phoneNumber = id.phoneNumber;
      state.userName = id.userName || 'Broomies Bakery';
    }
  }
  return {
    ...state,
    isSocketHolder: isHoldingLiveSocket(),
    activePeerUrl,
    instanceId: SELF_INSTANCE_ID
  };
}

// Initialize Baileys WhatsApp Socket with single-instance mutex + live peer awareness
export async function startWhatsAppEngine(forceNewSession = false): Promise<WAEngineState> {
  if (!forceNewSession && isHoldingLiveSocket()) {
    return getEngineState();
  }

  // If another container (e.g. br-oms.ai.studio) already holds the live socket,
  // NEVER start a duplicate Baileys socket unless explicitly forcing a new link.
  if (!forceNewSession) {
    const mirrored = await syncPeerAndCloudState();
    if (mirrored) {
      return getEngineState();
    }
  }

  if (startingPromise && !forceNewSession) {
    return startingPromise;
  }

  const runStart = async (): Promise<WAEngineState> => {
    const myGen = ++socketGeneration;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    cleanupExistingSocket();

    shouldReconnect = true;
    autoReconnectHaltedByPhone = false;
    state.lastError = null;

    try {
      if (forceNewSession) {
        conflictRetryCount = 0;
        auth401RetryCount = 0;
        version405RetryCount = 0;
        activePeerUrl = null;
        state.activePeerUrl = null;
        // Only clear local directory so a fresh QR/pairing starts; keep cloud until explicit Unlink or new pair overwrites it
        wipeDeadCredentials(false);
        state.connected = false;
        state.alreadyLinkedOnOtherDevice = false;
        state.isSocketHolder = false;
        state.phoneNumber = undefined;
        state.userName = undefined;
        state.qrCode = null;
        state.qrRaw = null;
        state.pairingCode = null;
        state.sessionState = 'connecting';
      } else {
        // Re-check right before opening socket to guarantee zero conflict races
        const mirroredNow = await syncPeerAndCloudState(true);
        if (mirroredNow) {
          return getEngineState();
        }

        // Atomic Cloud Leader Claim Election: prevent two scaling/restarting containers from opening Baileys at once
        try {
          const existingLeaderRes = await fetch(CLOUD_LEADER_URL).catch(() => null);
          const existingLeader: any = existingLeaderRes?.ok ? await existingLeaderRes.json().catch(() => null) : null;
          if (
            existingLeader &&
            existingLeader.instanceId &&
            existingLeader.instanceId !== SELF_INSTANCE_ID &&
            Date.now() - Number(existingLeader.updatedAt || 0) < LEADER_TTL_MS &&
            (existingLeader.connected === true || existingLeader.claiming === true)
          ) {
            await syncPeerAndCloudState(true);
            return getEngineState();
          }

          await fetch(CLOUD_LEADER_URL, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              instanceId: SELF_INSTANCE_ID,
              claiming: true,
              connected: false,
              updatedAt: Date.now()
            })
          }).catch(() => {});

          await new Promise((r) => setTimeout(r, 1200));

          const verifyRes = await fetch(CLOUD_LEADER_URL).catch(() => null);
          const verifiedLeader: any = verifyRes?.ok ? await verifyRes.json().catch(() => null) : null;
          if (verifiedLeader && verifiedLeader.instanceId && verifiedLeader.instanceId !== SELF_INSTANCE_ID) {
            await syncPeerAndCloudState(true);
            return getEngineState();
          }
        } catch {}
      }

      if (myGen !== socketGeneration) {
        return getEngineState();
      }

      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
      }

      if (!forceNewSession && !hasExistingSession()) {
        await restoreSessionFromCloud();
      }

      if (!forceNewSession) {
        const id = extractIdentityFromCreds();
        if (id.phoneNumber) {
          state.phoneNumber = id.phoneNumber;
          state.userName = id.userName || 'Broomies Bakery';
        }
      }

      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const {
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestWaWebVersion,
        fetchLatestBaileysVersion,
        makeCacheableSignalKeyStore,
        Browsers
      } = baileys as any;

      const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
      const silentLogger = pino({ level: 'silent' });

      // Always prefer live WhatsApp Web version (fetchLatestWaWebVersion) so WA never rejects with 405
      let version: [number, number, number] = [...DEFAULT_WA_VERSION];
      try {
        if (fs.existsSync(versionCachePath)) {
          const cachedV = JSON.parse(fs.readFileSync(versionCachePath, 'utf-8'));
          if (
            Array.isArray(cachedV?.version) &&
            cachedV.version.length === 3 &&
            Number(cachedV.version[2]) >= DEFAULT_WA_VERSION[2] &&
            Date.now() - Number(cachedV?.updatedAt || 0) < 12 * 60 * 60 * 1000
          ) {
            version = cachedV.version as [number, number, number];
          }
        }
      } catch {}
      try {
        const fetcher = typeof fetchLatestWaWebVersion === 'function'
          ? () => fetchLatestWaWebVersion({})
          : () => fetchLatestBaileysVersion();
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000));
        const vData: any = await Promise.race([fetcher(), timeoutPromise]);
        if (
          vData?.version &&
          Array.isArray(vData.version) &&
          vData.version.length === 3 &&
          Number(vData.version[2]) >= DEFAULT_WA_VERSION[2]
        ) {
          version = vData.version as [number, number, number];
          try {
            const dataDir = path.dirname(versionCachePath);
            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(versionCachePath, JSON.stringify({ version, updatedAt: Date.now() }), 'utf-8');
          } catch {}
        }
      } catch {}

      if (myGen !== socketGeneration) {
        return getEngineState();
      }

      const authPayload = typeof makeCacheableSignalKeyStore === 'function'
        ? {
            creds: authState.creds,
            keys: makeCacheableSignalKeyStore(authState.keys, silentLogger)
          }
        : authState;

      const browserTuple =
        Browsers && typeof Browsers.ubuntu === 'function'
          ? Browsers.ubuntu('Chrome')
          : (['Ubuntu', 'Chrome', '20.0.04'] as [string, string, string]);

      const sock = makeWASocket({
        version,
        auth: authPayload,
        logger: silentLogger,
        printQRInTerminal: false,
        browser: browserTuple,
        syncFullHistory: false,
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000,
        retryRequestDelayMs: 500
      });

      socketInstance = sock;
      lastSocketActivityAt = Date.now();

      // Credentials update handler (backup both QR-linked and pairing-code-linked sessions cleanly)
      sock.ev.on('creds.update', async () => {
        if (myGen !== socketGeneration) return;
        try {
          lastSocketActivityAt = Date.now();
          await saveCreds();
          if (isValidPairedCreds(sock.authState?.creds) && !state.alreadyLinkedOnOtherDevice) {
            const id = extractIdentityFromCreds();
            if (id.phoneNumber) {
              state.phoneNumber = id.phoneNumber;
              state.userName = id.userName || 'Broomies Bakery';
            }
            backupCreds();
          }
        } catch (err) {
          console.error('Error saving creds:', err);
        }
      });

      // Connection update handler
      sock.ev.on('connection.update', async (update: any) => {
        if (myGen !== socketGeneration) return;
        lastSocketActivityAt = Date.now();
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          state.qrRaw = qr;
          state.connected = false;
          state.alreadyLinkedOnOtherDevice = false;
          state.isSocketHolder = false;
          state.sessionState = 'pairing';
          state.qrExpiresAt = Date.now() + 60000;
          try {
            state.qrCode = await QRCode.toDataURL(qr, {
              width: 340,
              margin: 2,
              color: {
                dark: '#0f172a',
                light: '#ffffff'
              }
            });
            console.log('✅ Fresh WhatsApp QR Code generated successfully!');
          } catch (err: any) {
            console.error('Error generating QR data URL:', err);
          }
        }

        if (connection === 'open') {
          conflictRetryCount = 0;
          auth401RetryCount = 0;
          autoReconnectHaltedByPhone = false;
          activePeerUrl = null;
          state.activePeerUrl = null;
          state.connected = true;
          state.alreadyLinkedOnOtherDevice = false;
          state.isSocketHolder = true;
          state.sessionState = 'connected';
          state.qrCode = null;
          state.qrRaw = null;
          state.pairingCode = null;
          state.lastError = null;
          state.lastConnectedAt = new Date().toISOString();

          if (sock.user) {
            const rawId = sock.user.id || '';
            const cleanPhone = rawId.split(':')[0].replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
            state.phoneNumber = cleanPhone ? `+${cleanPhone}` : state.phoneNumber;
            state.userName = sock.user.name || state.userName || 'Broomies Bakery';
          }
          try { await saveCreds(); } catch {}
          backupCreds();
          backupSessionToCloud(true).catch(() => {});
          publishLeaderLease(true).catch(() => {});
          console.log('✅ WhatsApp Multi-Device Connected! Phone:', state.phoneNumber);

          for (const cb of connectedListeners) {
            try {
              cb(state.phoneNumber);
            } catch (e) {
              console.error('Error in onConnected listener:', e);
            }
          }
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
          const errRaw = (() => {
            try { return JSON.stringify(lastDisconnect?.error || {}); } catch { return String(lastDisconnect?.error || ''); }
          })();
          const isExplicitDeviceRemoved = /device_removed|intentional logout/i.test(errRaw);
          const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

          state.isSocketHolder = false;

          if (isLoggedOut) {
            const failedMeId = getCurrentLocalMeId();
            if (failedMeId) {
              revokedMeIds.add(failedMeId);
            }
            cleanupExistingSocket();
            await publishLeaderLease(false).catch(() => {});

            // 1. Check if an external live peer already holds an active session
            const peerAlive = await syncPeerAndCloudState(true);
            if (peerAlive) {
              console.log('ℹ️ Local WhatsApp token superseded; live peer holds active session. Switched cleanly to Mirror Mode.');
              wipeDeadCredentials(false);
              return;
            }

            // 2. Check once whether Cloud has a DIFFERENT, non-revoked session we can restore
            if (!isExplicitDeviceRemoved && shouldReconnect && auth401RetryCount < 1) {
              auth401RetryCount++;
              const restoredNewer = await restoreSessionFromCloud().catch(() => false);
              const restoredMeId = restoredNewer ? getCurrentLocalMeId() : null;
              if (restoredNewer && restoredMeId && restoredMeId !== failedMeId && !revokedMeIds.has(restoredMeId)) {
                console.log('🔄 Found newer non-revoked WhatsApp session in Cloud; reconnecting cleanly...');
                state.connected = false;
                state.sessionState = 'connecting';
                if (reconnectTimer) clearTimeout(reconnectTimer);
                reconnectTimer = setTimeout(() => {
                  startWhatsAppEngine(false).catch(() => {});
                }, 2000);
                return;
              }
            }

            // 3. Device token was rejected by WhatsApp (401/device_removed) and no peer/newer cloud session exists:
            //    clean up the dead token once so boots & QR generation work cleanly without repeating 401 failures!
            console.log(`ℹ️ WhatsApp linked device (${failedMeId || 'unknown'}) is no longer active on phone (${statusCode}). Ready for fresh QR link.`);
            autoReconnectHaltedByPhone = true;
            wipeDeadCredentials(false);
            clearCloudIfMatchingMeId(failedMeId).catch(() => {});
            state.connected = false;
            state.alreadyLinkedOnOtherDevice = false;
            state.phoneNumber = undefined;
            state.userName = undefined;
            state.sessionState = 'disconnected';
            state.lastError = isExplicitDeviceRemoved
              ? 'WhatsApp was unlinked from your phone (Linked Devices). Scan QR Code to link again.'
              : 'Previous WhatsApp device session expired on phone. Scan QR Code once to re-link permanently.';
            return;
          }

          console.log(`WhatsApp connection closed. Status Code: ${statusCode}`);

          if (statusCode === 405) {
            try {
              if (fs.existsSync(versionCachePath)) fs.unlinkSync(versionCachePath);
            } catch {}
            cleanupExistingSocket();
            state.connected = false;
            state.qrCode = null;
            state.qrRaw = null;
            if (shouldReconnect && version405RetryCount < 2) {
              version405RetryCount++;
              state.sessionState = 'connecting';
              if (reconnectTimer) clearTimeout(reconnectTimer);
              reconnectTimer = setTimeout(() => {
                startWhatsAppEngine(forceNewSession && !hasExistingSession()).catch(() => {});
              }, 1500);
            } else {
              state.sessionState = 'disconnected';
              state.lastError = 'WhatsApp rejected handshake (405). Click Generate QR Code again to retry.';
            }
            return;
          }

          if (isRestartRequired) {
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              startWhatsAppEngine(false).catch(() => {});
            }, 400);
            return;
          }

          if (isReplaced) {
            cleanupExistingSocket();
            const peerAlive = await syncPeerAndCloudState(true);
            if (peerAlive) {
              // Live peer holds the active socket cleanly — remain in Mirror Mode without fighting!
              return;
            }
            const id = extractIdentityFromCreds();
            if (id.phoneNumber) {
              state.phoneNumber = id.phoneNumber;
              state.userName = id.userName || 'Broomies Bakery';
            }
            state.connected = true;
            state.alreadyLinkedOnOtherDevice = true;
            state.sessionState = 'connected';
            if (shouldReconnect) {
              conflictRetryCount = Math.min(conflictRetryCount + 1, 10);
              const delayMs = 30000 + conflictRetryCount * 10000;
              if (reconnectTimer) clearTimeout(reconnectTimer);
              reconnectTimer = setTimeout(() => {
                startWhatsAppEngine(false).catch(() => {});
              }, delayMs);
            }
            return;
          }

          // Transient network error (408, 428, 500, 503, idle timeout) -> keep session & reconnect quickly!
          if (shouldReconnect) {
            state.connected = false;
            state.sessionState = hasExistingSession() ? 'connecting' : 'disconnected';
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              startWhatsAppEngine(false).catch(() => {});
            }, 2500);
          } else {
            state.connected = false;
            state.sessionState = 'disconnected';
          }
        }
      });

      return getEngineState();
    } catch (err: any) {
      state.connected = false;
      state.isSocketHolder = false;
      state.sessionState = 'disconnected';
      state.lastError = err.message || String(err);
      console.error('Notice starting WhatsApp engine:', err);
      return getEngineState();
    }
  };

  startingPromise = runStart().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

// Request 8-Digit Phone Number Pairing Code
export async function requestWhatsAppPairingCode(phoneNumberInput: string): Promise<{ success: boolean; pairingCode?: string; error?: string }> {
  try {
    const cleanPhone = String(phoneNumberInput || '').replace(/[^0-9]/g, '');
    const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
    if (formattedPhone.length < 10) {
      return { success: false, error: 'Please enter a valid 10-digit WhatsApp mobile number.' };
    }

    if (!socketInstance || state.connected || state.sessionState !== 'pairing') {
      await startWhatsAppEngine(true);
      // Wait up to 6s for the fresh socket to reach pairing/open state before calling requestPairingCode
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        if (socketInstance && (state.qrRaw || isSocketWsAlive(socketInstance))) {
          if (state.qrRaw) break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    if (socketInstance && typeof socketInstance.requestPairingCode === 'function') {
      const code = await socketInstance.requestPairingCode(formattedPhone);
      const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
      state.pairingCode = formattedCode;
      state.sessionState = 'pairing';
      state.lastError = null;
      return { success: true, pairingCode: formattedCode };
    }
    return { success: false, error: 'Socket is initializing, please try again in 2 seconds or use QR Code.' };
  } catch (err: any) {
    return { success: false, error: err.message || 'Could not generate pairing code. Please use QR Code scan.' };
  }
}

// Disconnect and wipe credentials (including Cloud) ONLY when explicitly requested by user
export async function disconnectWhatsAppEngine(): Promise<WAEngineState> {
  socketGeneration++;
  shouldReconnect = false;
  autoReconnectHaltedByPhone = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (cloudBackupTimer) {
    clearTimeout(cloudBackupTimer);
    cloudBackupTimer = null;
  }

  const currentMeId = getCurrentLocalMeId();
  if (currentMeId) {
    revokedMeIds.add(currentMeId);
  }

  // If currently mirroring an external live peer, ask it to unlink too (with timeout)
  const peerToDisconnect = activePeerUrl;
  if (peerToDisconnect && state.alreadyLinkedOnOtherDevice) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 3000);
      await fetch(`${peerToDisconnect}/api/whatsapp/disconnect`, {
        method: 'POST',
        headers: { 'x-wa-peer-probe': '1', 'x-wa-probe-instance': SELF_INSTANCE_ID },
        signal: controller.signal
      }).finally(() => clearTimeout(t));
    } catch {}
  }

  // Safely log out socket with 3s timeout so half-open sockets never hang logout
  if (socketInstance) {
    const sockToClose = socketInstance;
    if (state.connected && isSocketWsAlive(sockToClose)) {
      try {
        await Promise.race([
          sockToClose.logout(),
          new Promise((resolve) => setTimeout(resolve, 3000))
        ]);
      } catch {}
    }
    cleanupExistingSocket();
  }

  // Wipe local credentials AND await cloud deletion BEFORE returning so status polling never resurrects old session
  wipeDeadCredentials(false);
  await Promise.allSettled([
    publishLeaderLease(false),
    wipeCloudCredentials()
  ]);

  activePeerUrl = null;
  lastPeerProbeAt = Date.now();
  lastBackedUpSessionDigest = '';
  lastFirestoreLeaderKey = '';
  state.activePeerUrl = null;
  state.connected = false;
  state.alreadyLinkedOnOtherDevice = false;
  state.isSocketHolder = false;
  state.cloudSynced = false;
  state.sessionState = 'disconnected';
  state.phoneNumber = undefined;
  state.userName = undefined;
  state.qrCode = null;
  state.qrRaw = null;
  state.pairingCode = null;
  state.lastError = null;

  return getEngineState();
}

// Send Real Message via Baileys Multi-Device Socket (only if local container holds the socket;
// peer relay is handled cleanly in api/index.ts)
export async function sendWhatsAppEngineMessage(phone: string, message: string): Promise<{ success: boolean; messageId?: string; error?: string }> {
  if (!socketInstance || !state.connected || state.alreadyLinkedOnOtherDevice) {
    const mirrored = await syncPeerAndCloudState();
    if (mirrored) {
      return {
        success: false,
        error: 'Session is active on live peer; relay via peer endpoint.'
      };
    }

    try {
      let hasSaved = hasExistingSession();
      if (!hasSaved) {
        hasSaved = await restoreSessionFromCloud();
      }
      if (hasSaved) {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        startWhatsAppEngine(false).catch(() => {});
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } catch {}
  }

  if (!socketInstance || !state.connected || state.alreadyLinkedOnOtherDevice) {
    return {
      success: false,
      error: 'Official WhatsApp socket is not connected on this node.'
    };
  }

  try {
    const cleanDigits = phone.replace(/[^0-9]/g, '');
    const recipient = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
    let targetJid = `${recipient}@s.whatsapp.net`;

    if (typeof socketInstance.onWhatsApp === 'function') {
      try {
        const checkPromise = socketInstance.onWhatsApp(targetJid);
        const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(null), 2500));
        const results: any = await Promise.race([checkPromise, timeoutPromise]);
        if (Array.isArray(results) && results[0]?.jid) {
          targetJid = results[0].jid;
        }
      } catch {}
    }

    const result = await socketInstance.sendMessage(targetJid, { text: message });
    return {
      success: true,
      messageId: result?.key?.id || `baileys-${Date.now()}`
    };
  } catch (err: any) {
    console.error('Baileys message send failed:', err);
    return {
      success: false,
      error: err.message || 'Failed to send WhatsApp message via socket'
    };
  }
}

// Graceful shutdown handover: close WS cleanly WITHOUT logging out, backup paired session, release lease
const handleProcessShutdown = async () => {
  if (hasExistingSession() && !state.alreadyLinkedOnOtherDevice) {
    try {
      await backupSessionToCloud(true);
    } catch {}
  }
  if (socketInstance) {
    try {
      socketInstance.end?.(undefined);
      socketInstance = null;
    } catch {}
    await publishLeaderLease(false).catch(() => {});
  }
};
process.once('SIGTERM', () => { handleProcessShutdown().catch(() => {}); });
process.once('SIGINT', () => { handleProcessShutdown().catch(() => {}); });
