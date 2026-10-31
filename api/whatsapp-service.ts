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
}

type ConnectionCallback = (phone?: string) => void;
const connectedListeners: ConnectionCallback[] = [];

export function registerOnConnectedListener(cb: ConnectionCallback) {
  connectedListeners.push(cb);
}

let socketInstance: any = null;
let startingPromise: Promise<WAEngineState> | null = null;
let shouldReconnect = true;
let reconnectTimer: NodeJS.Timeout | null = null;
let conflictRetryCount = 0;

const sessionDir = path.join(process.cwd(), '.data', 'wa_session');
const backupCredsPath = path.join(process.cwd(), '.data', 'wa_session_backup.json');
const CLOUD_SESSION_URL = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app/broomies_config/wa_cloud_session.json';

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
  cloudSynced: false
};

// Extract saved phone & name from creds.json if available (ONLY from active .data directory, never old git repo)
export function extractIdentityFromCreds(): { phoneNumber?: string; userName?: string } {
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
          const me = parsed?.me || parsed?.creds?.me;
          if (me && me.id) {
            const cleanPhone = String(me.id).split(':')[0].replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
            if (cleanPhone) {
              return {
                phoneNumber: `+${cleanPhone}`,
                userName: me.name || 'Broomies Bakery'
              };
            }
          }
        }
      }
    }
  } catch {}
  return {};
}

// Backup all session json files to Firebase Realtime Database
export async function backupSessionToCloud(): Promise<void> {
  try {
    if (!fs.existsSync(sessionDir)) return;
    const fileNames = fs.readdirSync(sessionDir);
    const files: { name: string; content: string }[] = [];
    for (const name of fileNames) {
      if (name.endsWith('.json')) {
        try {
          const content = fs.readFileSync(path.join(sessionDir, name), 'utf-8');
          if (content && content.length > 5) {
            files.push({ name, content });
          }
        } catch {}
      }
    }
    if (files.length === 0) return;

    const identity = extractIdentityFromCreds();
    const payload = {
      files,
      phoneNumber: state.phoneNumber || identity.phoneNumber || undefined,
      userName: state.userName || identity.userName || 'Broomies Bakery',
      connected: true,
      updatedAt: Date.now()
    };

    await fetch(CLOUD_SESSION_URL, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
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

// Restore session from Firebase Realtime Database
export async function restoreSessionFromCloud(): Promise<boolean> {
  try {
    const res = await fetch(CLOUD_SESSION_URL);
    if (!res.ok) return false;
    const data = await res.json();
    if (!data || !Array.isArray(data.files) || data.files.length === 0) return false;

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

// Restore backup creds if missing on disk (checks ONLY .data/wa_session_backup.json, never stale repo files)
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

// Check if valid credentials exist on disk or backup
export function hasExistingSession(): boolean {
  try {
    const credsPath = path.join(sessionDir, 'creds.json');
    if (fs.existsSync(credsPath)) {
      const stat = fs.statSync(credsPath);
      if (stat.size > 200) {
        const content = fs.readFileSync(credsPath, 'utf-8');
        const parsed = JSON.parse(content);
        if (parsed && (parsed.creds || parsed.me || parsed.account || parsed.noiseKey)) return true;
      }
    }
    return restoreBackupCreds();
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
}

function wipeDeadCredentials() {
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
  try {
    fetch(CLOUD_SESSION_URL, { method: 'DELETE' }).catch(() => {});
  } catch {}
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
  return { ...state };
}

// Initialize Baileys WhatsApp Socket with single-instance mutex protection
export async function startWhatsAppEngine(forceNewSession = false): Promise<WAEngineState> {
  if (!forceNewSession && socketInstance && state.connected && !state.alreadyLinkedOnOtherDevice) {
    return getEngineState();
  }

  if (startingPromise && !forceNewSession) {
    return startingPromise;
  }

  const runStart = async (): Promise<WAEngineState> => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    // Always clean up any old socket before creating a new one so two sockets never conflict!
    cleanupExistingSocket();

    shouldReconnect = true;
    state.lastError = null;

    try {
      if (forceNewSession) {
        conflictRetryCount = 0;
        wipeDeadCredentials();
        state.connected = false;
        state.alreadyLinkedOnOtherDevice = false;
        state.phoneNumber = undefined;
        state.userName = undefined;
        state.qrCode = null;
        state.qrRaw = null;
        state.pairingCode = null;
        state.sessionState = 'connecting';
      }

      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
      }

      if (!forceNewSession && !fs.existsSync(path.join(sessionDir, 'creds.json'))) {
        const restoredLocal = restoreBackupCreds();
        if (!restoredLocal) {
          await restoreSessionFromCloud();
        }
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
        keepAliveIntervalMs: 20000,
        retryRequestDelayMs: 500
      });

      socketInstance = sock;

      // Credentials update handler
      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
          const id = extractIdentityFromCreds();
          if (id.phoneNumber) {
            state.phoneNumber = id.phoneNumber;
            state.userName = id.userName || 'Broomies Bakery';
          }
          backupCreds();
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
          state.connected = true;
          state.alreadyLinkedOnOtherDevice = false;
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
          scheduleCloudBackup();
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

          if (isLoggedOut) {
            // Session was explicitly logged out from phone or expired (401).
            // Wipe dead credentials so it doesn't loop on 401, and mark disconnected cleanly.
            cleanupExistingSocket();
            wipeDeadCredentials();
            state.connected = false;
            state.alreadyLinkedOnOtherDevice = false;
            state.phoneNumber = undefined;
            state.userName = undefined;
            state.sessionState = 'disconnected';
            state.lastError = 'Session logged out from phone. Please scan QR code once to link.';
            return;
          }

          if (isRestartRequired) {
            // Immediate reconnect required after QR scan / pairing handshake
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              startWhatsAppEngine(false).catch(() => {});
            }, 400);
            return;
          }

          if (isReplaced) {
            // Another instance (e.g., deployed production URL) took over the stream
            const id = extractIdentityFromCreds();
            if (id.phoneNumber) {
              state.phoneNumber = id.phoneNumber;
              state.userName = id.userName || 'Broomies Bakery';
            }
            state.connected = false;
            state.alreadyLinkedOnOtherDevice = true;
            state.sessionState = 'connected';
            if (shouldReconnect) {
              conflictRetryCount = Math.min(conflictRetryCount + 1, 10);
              const delayMs = 20000 + conflictRetryCount * 5000;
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

// Disconnect and wipe credentials ONLY when explicitly requested by user
export async function disconnectWhatsAppEngine(): Promise<WAEngineState> {
  shouldReconnect = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (socketInstance) {
    try {
      await socketInstance.logout();
    } catch {}
    cleanupExistingSocket();
  }

  wipeDeadCredentials();

  state.connected = false;
  state.alreadyLinkedOnOtherDevice = false;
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

// Send Real Message via Baileys Multi-Device Socket (with automatic reconnect attempt)
export async function sendWhatsAppEngineMessage(phone: string, message: string): Promise<{ success: boolean; messageId?: string; error?: string }> {
  if (!socketInstance || !state.connected) {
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
          if (socketInstance && state.connected) {
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    } catch {}
  }

  if (!socketInstance || !state.connected) {
    return {
      success: false,
      error: 'Official WhatsApp socket is not connected. Please open WhatsApp Automation Hub and scan the QR Code or use 8-Digit Pairing Code once.'
    };
  }

  try {
    const cleanDigits = phone.replace(/[^0-9]/g, '');
    const recipient = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
    let targetJid = `${recipient}@s.whatsapp.net`;

    // Resolve canonical JID if onWhatsApp is supported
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
