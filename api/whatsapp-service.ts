import path from 'path';
import fs from 'fs';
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

let activePeerUrl: string | null = null;
let isSelfPeerUrl = false;
let lastPeerProbeAt = 0;
let peerProbeInFlight: Promise<boolean> | null = null;
let triggeredPeerCloudBackupOnce = false;

const sessionDir = path.join(process.cwd(), '.data', 'wa_session');
const backupCredsPath = path.join(process.cwd(), '.data', 'wa_session_backup.json');
const CLOUD_SESSION_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_cloud_session.json';
const CLOUD_SESSION_ARCHIVE_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_cloud_session_archive.json';
const CLOUD_LEADER_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_live_leader.json';
const LEADER_TTL_MS = 45000;

let cloudBackupTimer: NodeJS.Timeout | null = null;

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

export function isHoldingLiveSocket(): boolean {
  return Boolean(socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice);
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

// Extract saved phone & name from creds.json ONLY if genuinely registered/paired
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
          const isRegistered = parsed?.registered === true || Boolean(parsed?.creds?.registered === true);
          const me = parsed?.me || parsed?.creds?.me;
          if (me && me.id && isRegistered) {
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

    if (firestoreCloudHooks.saveLeader) {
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

// Backup ONLY truly registered, connected session files cleanly (< 450 KB so Firestore & RTDB never reject/bloat)
export async function backupSessionToCloud(): Promise<void> {
  try {
    if (!fs.existsSync(sessionDir)) return;
    if (!state.connected || state.alreadyLinkedOnOtherDevice || !socketInstance) {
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
    // CRITICAL: Never overwrite valid Cloud Backup with an unregistered / unpaired creds.json!
    if (!parsedCreds || parsedCreds.registered !== true || !parsedCreds.me?.id) {
      return;
    }

    const fileNames = fs.readdirSync(sessionDir);
    const files: { name: string; content: string }[] = [];

    // Filter out bulky tctoken-* files (thousands of tiny privacy tokens that exceed Firestore's 1 MiB cap)
    const prioritized = [...fileNames]
      .filter((n) => n.endsWith('.json') && !n.startsWith('tctoken-'))
      .sort((a, b) => {
        if (a === 'creds.json') return -1;
        if (b === 'creds.json') return 1;
        if (a.startsWith('app-state-sync-') && !b.startsWith('app-state-sync-')) return -1;
        if (!a.startsWith('app-state-sync-') && b.startsWith('app-state-sync-')) return 1;
        if (a.startsWith('session-') && !b.startsWith('session-')) return -1;
        if (!a.startsWith('session-') && b.startsWith('session-')) return 1;
        return a.localeCompare(b);
      });

    let totalBytes = 0;
    let preKeyCount = 0;
    for (const name of prioritized) {
      if (name.startsWith('pre-key-')) {
        if (preKeyCount >= 150) continue;
        preKeyCount++;
      }
      try {
        const content = fs.readFileSync(path.join(sessionDir, name), 'utf-8');
        if (content && content.length > 5) {
          if (totalBytes + content.length > 420000 && name !== 'creds.json') {
            continue; // Stay comfortably under 500KB (safe for both RTDB & Firestore 1MB limit)
          }
          files.push({ name, content });
          totalBytes += content.length;
        }
      } catch {}
    }
    if (files.length === 0) return;

    const cleanPhone = String(parsedCreds.me.id).split(':')[0].replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
    const payload = {
      files,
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

    state.cloudSynced = true;
  } catch (err) {
    console.error('Failed backing up WA session to cloud:', err);
  }
}

// Debounced cloud backup
export function scheduleCloudBackup(): void {
  if (cloudBackupTimer) clearTimeout(cloudBackupTimer);
  cloudBackupTimer = setTimeout(() => {
    backupSessionToCloud().catch(() => {});
  }, 2000);
}

// Periodic cloud backup + leader lease heartbeat every 20s while socket is active
setInterval(() => {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
    publishLeaderLease(true).catch(() => {});
  }
}, 20000);

setInterval(() => {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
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

function isValidBackupPayload(data: any): boolean {
  if (!data || !Array.isArray(data.files) || data.files.length === 0) return false;
  const credsFile = data.files.find((f: any) => f?.name === 'creds.json');
  if (!credsFile?.content) return false;
  try {
    const parsed = JSON.parse(credsFile.content);
    return Boolean(parsed && parsed.registered === true && parsed.me?.id);
  } catch {
    return false;
  }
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
    if (!data) return false;

    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }

    let hasCreds = false;
    for (const item of data.files) {
      if (item && item.name && item.content) {
        fs.writeFileSync(path.join(sessionDir, item.name), item.content, 'utf-8');
        if (item.name === 'creds.json') {
          hasCreds = true;
          try {
            fs.writeFileSync(backupCredsPath, item.content, 'utf-8');
          } catch {}
        }
      }
    }

    if (hasCreds) {
      state.cloudSynced = true;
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
      const id = extractIdentityFromCreds();
      if (id.phoneNumber && !state.phoneNumber) state.phoneNumber = id.phoneNumber;
      if (id.userName && !state.userName) state.userName = id.userName;
      return true;
    }

    if (fs.existsSync(backupCredsPath)) {
      const raw = fs.readFileSync(backupCredsPath, 'utf-8');
      if (raw && raw.length > 200) {
        fs.writeFileSync(credsPath, raw, 'utf-8');
        const id = extractIdentityFromCreds();
        if (id.phoneNumber) state.phoneNumber = id.phoneNumber;
        if (id.userName) state.userName = id.userName;
        return true;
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
        const backupDir = path.join(process.cwd(), '.data');
        if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(backupCredsPath, raw, 'utf-8');
      }
    }
  } catch (err) {
    console.error('Failed to backup WA creds locally:', err);
  }
  scheduleCloudBackup();
}

// Check if valid REGISTERED credentials exist on disk or backup
export function hasExistingSession(): boolean {
  try {
    const credsPath = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(credsPath)) {
      const stat = fs.statSync(credsPath);
      if (stat.size > 200) {
        const content = fs.readFileSync(credsPath, 'utf-8');
        const parsed = JSON.parse(content);
        if (parsed && parsed.registered === true && parsed.me?.id) return true;
      }
    }
    if (fs.existsSync(backupCredsPath)) {
      const raw = fs.readFileSync(backupCredsPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.registered === true && parsed.me?.id) {
        return restoreBackupCreds();
      }
    }
    return false;
  } catch {
    return false;
  }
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
    try {
      fetch(CLOUD_SESSION_URL, { method: 'DELETE' }).catch(() => {});
      fetch(CLOUD_SESSION_ARCHIVE_URL, { method: 'DELETE' }).catch(() => {});
      fetch(CLOUD_LEADER_URL, { method: 'DELETE' }).catch(() => {});
      if (firestoreCloudHooks.clearSession) {
        firestoreCloudHooks.clearSession().catch(() => {});
      }
    } catch {}
  }
}

// Get current live state
export function getEngineState(): WAEngineState {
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
  if (!forceNewSession && socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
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
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    cleanupExistingSocket();

    shouldReconnect = true;
    state.lastError = null;

    try {
      if (forceNewSession) {
        conflictRetryCount = 0;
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
      const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys as any;

      const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
      const silentLogger = pino({ level: 'silent' });

      let version: [number, number, number] = [2, 3000, 1015901307];
      try {
        const vPromise = fetchLatestBaileysVersion();
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000));
        const vData: any = await Promise.race([vPromise, timeoutPromise]);
        if (vData?.version) version = vData.version as [number, number, number];
      } catch {}

      const authPayload = typeof makeCacheableSignalKeyStore === 'function'
        ? {
            creds: authState.creds,
            keys: makeCacheableSignalKeyStore(authState.keys, silentLogger)
          }
        : authState;

      const sock = makeWASocket({
        version,
        auth: authPayload,
        logger: silentLogger,
        printQRInTerminal: false,
        browser: ['Broomies OMS', 'Chrome', '122.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000,
        retryRequestDelayMs: 500
      });

      socketInstance = sock;

      // Credentials update handler (only backup to Cloud once genuinely paired & connected)
      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
          if (sock.authState?.creds?.registered === true && state.connected && !state.alreadyLinkedOnOtherDevice) {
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
          backupCreds();
          backupSessionToCloud().catch(() => {});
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
          const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

          console.log(`WhatsApp connection closed. Status Code: ${statusCode}`);
          state.isSocketHolder = false;

          if (isLoggedOut) {
            cleanupExistingSocket();
            // Before assuming phone logged out, check if an external live peer actually holds the session!
            const peerAlive = await syncPeerAndCloudState(true);
            if (peerAlive) {
              console.log('ℹ️ Local socket closed (401), but Live Peer holds active session. Switched cleanly to Mirror Mode.');
              wipeDeadCredentials(false);
              return;
            }
            wipeDeadCredentials(false);
            state.connected = false;
            state.alreadyLinkedOnOtherDevice = false;
            state.phoneNumber = undefined;
            state.userName = undefined;
            state.sessionState = 'disconnected';
            state.lastError = 'Session requires fresh link. Click Generate QR Code or Restore Cloud Session.';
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

          // Transient network error (408, 428, 500, 503, etc.) -> keep session & reconnect quickly!
          if (shouldReconnect) {
            state.sessionState = state.phoneNumber ? 'connected' : 'connecting';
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

    if (!socketInstance || state.connected) {
      await startWhatsAppEngine(true);
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (socketInstance && typeof socketInstance.requestPairingCode === 'function') {
      const code = await socketInstance.requestPairingCode(formattedPhone);
      const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
      state.pairingCode = formattedCode;
      state.sessionState = 'pairing';
      return { success: true, pairingCode: formattedCode };
    }
    return { success: false, error: 'Socket is initializing, please try again in 2 seconds or use QR Code.' };
  } catch (err: any) {
    return { success: false, error: err.message || 'Could not generate pairing code. Please use QR Code scan.' };
  }
}

// Disconnect and wipe credentials (including Cloud) ONLY when explicitly requested by user
export async function disconnectWhatsAppEngine(): Promise<WAEngineState> {
  shouldReconnect = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // If currently mirroring an external live peer, ask it to unlink too
  const peerToDisconnect = activePeerUrl;
  if (peerToDisconnect && state.alreadyLinkedOnOtherDevice) {
    try {
      await fetch(`${peerToDisconnect}/api/whatsapp/disconnect`, {
        method: 'POST',
        headers: { 'x-wa-peer-probe': '1', 'x-wa-probe-instance': SELF_INSTANCE_ID }
      }).catch(() => {});
    } catch {}
  }

  if (socketInstance) {
    try {
      await socketInstance.logout();
    } catch {}
    cleanupExistingSocket();
  }

  await publishLeaderLease(false).catch(() => {});
  wipeDeadCredentials(true);

  activePeerUrl = null;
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

// Graceful shutdown handover: close WS cleanly WITHOUT logging out, backup registered session, release lease
const handleProcessShutdown = async () => {
  if (socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
    try {
      await backupSessionToCloud();
    } catch {}
    try {
      socketInstance.end?.(undefined);
      socketInstance = null;
    } catch {}
    await publishLeaderLease(false).catch(() => {});
  }
};
process.once('SIGTERM', () => { handleProcessShutdown().catch(() => {}); });
process.once('SIGINT', () => { handleProcessShutdown().catch(() => {}); });
