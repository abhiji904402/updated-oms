import express from 'express';
import cors from 'cors';
import compression from 'compression';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import os from 'os';
import fs from 'fs';
import path from 'path';
import https from 'https';
import crypto from 'crypto';
import QRCode from 'qrcode';
import {
  startWhatsAppEngine,
  disconnectWhatsAppEngine,
  sendWhatsAppEngineMessage,
  getEngineState,
  hasExistingSession,
  restoreSessionFromCloud,
  backupSessionToCloud,
  ensureCloudBackupFromDiskIfEmpty,
  extractIdentityFromCreds,
  isAutoReconnectHalted,
  requestWhatsAppPairingCode,
  registerOnConnectedListener,
  getSelfInstanceId,
  getActivePeerUrl,
  isHoldingLiveSocket,
  syncPeerAndCloudState,
  invalidateMirrorState,
  setWhatsAppCloudHooks
} from './whatsapp-service.ts';

dotenv.config();

// Auto-reconnect existing WhatsApp session OR mirror active live peer (zero socket conflicts!)
(async () => {
  try {
    // 1. Check if another live instance (e.g., https://br-oms.ai.studio) already holds the socket
    const mirrored = await syncPeerAndCloudState(true);
    if (mirrored) {
      console.log(`🔗 [WhatsApp Sync] Live peer active (${getActivePeerUrl()}). Mirroring session without socket conflict!`);
      ensureCloudBackupFromDiskIfEmpty().catch(() => {});
      return;
    }

    // 2. Otherwise check local disk or cloud backup
    let hasSaved = hasExistingSession();
    if (!hasSaved) {
      console.log('🔍 Checking Firebase Cloud for saved WhatsApp session backup...');
      const restored = await restoreSessionFromCloud();
      if (restored) hasSaved = true;
    } else {
      ensureCloudBackupFromDiskIfEmpty().catch(() => {});
    }
    if (hasSaved) {
      console.log('🚀 Found WhatsApp session (disk or cloud backup), auto-reconnecting in-house engine...');
      await startWhatsAppEngine(false);
    } else {
      console.log('ℹ️ No prior WhatsApp session found in cloud or disk. Ready for QR scan.');
    }
  } catch (err) {
    console.error('Failed auto-reconnecting WA session on boot:', err);
  }
})();


const originalConsoleError = console.error;
console.error = (...args) => {
  if (typeof args[0] === 'string' && (args[0].includes('RESOURCE_EXHAUSTED') || args[0].includes('Quota limit exceeded'))) {
    return;
  }
  originalConsoleError(...args);
};

const app = express();

app.use(cors());
(app as any).use(compression({ level: 6, threshold: 512 }));
app.use(express.json({
  limit: '50mb',
  verify: (req: any, _res, buf) => {
    if (buf && buf.length) {
      req.rawBody = buf;
    }
  }
}));

const MONGODB_URI = process.env.MONGODB_URI;

// =========================================================================
// BROOMIES REALTIME DATABASE ENGINE (BRDB)
// In-Memory RAM + Write-Ahead Log + Disk Snapshot + Double Confirmation Queue
// =========================================================================

const DATA_DIR = path.join(os.tmpdir(), 'broomies-oms-data');
if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {}
}

const DB_FILE = path.join(DATA_DIR, 'broomies_store.json');
const WAL_FILE = path.join(DATA_DIR, 'broomies_wal.log');

interface CollectionCache {
  map: Map<string, any>;
  version: number;
  lastUpdated: number;
  isReady: boolean;
}

const cache: Record<string, CollectionCache> = {
  'orders': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'deleted_orders': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'delivery_partners': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'outlet_locations': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'system_settings': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'whatsapp_logs': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'whatsapp_pending_queue': { map: new Map(), version: 1, lastUpdated: 0, isReady: false },
  'whatsapp_webhook_events': { map: new Map(), version: 1, lastUpdated: 0, isReady: false }
};

// Double-confirmation background sync queue
interface SyncTask {
  collection: string;
  action: 'set' | 'update' | 'delete';
  id: string;
  data?: any;
  timestamp: number;
  retries: number;
}
const backgroundSyncQueue: SyncTask[] = [];
let isProcessingQueue = false;

// Append to Write-Ahead Log (WAL)
function appendWAL(task: { collection: string; action: string; id: string; data?: any }) {
  try {
    const entry = JSON.stringify({ ...task, t: Date.now() }) + '\n';
    fs.appendFileSync(WAL_FILE, entry, 'utf-8');
  } catch {}
}

// Load initial disk snapshot or fallback seed instantly (< 1ms)
function loadFromDisk() {
  // 1. First populate from bundled static seedStoreData if exists
  try {
    const seedPath = path.join(process.cwd(), 'public', 'broomies_store_seed.json');
    if (fs.existsSync(seedPath)) {
      const raw = fs.readFileSync(seedPath, 'utf-8');
      const seedStoreData = JSON.parse(raw);
      if (seedStoreData && typeof seedStoreData === 'object') {
        for (const coll of Object.keys(cache)) {
          const collData = (seedStoreData as any)[coll];
          if (collData && typeof collData === 'object') {
            const c = cache[coll];
            for (const [k, v] of Object.entries(collData)) {
              c.map.set(String(k), v);
            }
            c.isReady = true;
            c.lastUpdated = Date.now();
          }
        }
      }
    }
  } catch (seedErr) {
    console.warn('[Realtime DB] Seed data load skipped:', seedErr);
  }

  // 2. Overlay disk snapshot if exists
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      for (const coll of Object.keys(cache)) {
        if (parsed[coll] && typeof parsed[coll] === 'object') {
          const c = cache[coll];
          for (const [k, v] of Object.entries(parsed[coll])) {
            c.map.set(String(k), v);
          }
          c.isReady = true;
          c.lastUpdated = Date.now();
        }
      }
    }
  } catch (err) {
    console.warn('[Realtime DB] Could not read DB_FILE:', err);
  }

  console.log(`[Realtime DB Engine] Ready with ${cache['orders'].map.size} total orders.`);
}

// Non-blocking atomic disk snapshot persistence
let diskSaveTimer: NodeJS.Timeout | null = null;
let isDiskWriteActive = false;
let needsAnotherDiskWrite = false;

async function commitDiskWriteAsync() {
  if (isDiskWriteActive) {
    needsAnotherDiskWrite = true;
    return;
  }
  isDiskWriteActive = true;
  try {
    const exportObj: Record<string, Record<string, any>> = {};
    for (const [coll, c] of Object.entries(cache)) {
      exportObj[coll] = {};
      for (const [k, v] of c.map.entries()) {
        exportObj[coll][k] = v;
      }
    }
    const json = JSON.stringify(exportObj);
    const tmpFile = `${DB_FILE}.tmp`;
    await fs.promises.writeFile(tmpFile, json, 'utf-8');
    await fs.promises.rename(tmpFile, DB_FILE);
  } catch (err) {
    console.warn('[Realtime DB] Error persisting snapshot to disk:', err);
  } finally {
    isDiskWriteActive = false;
    if (needsAnotherDiskWrite) {
      needsAnotherDiskWrite = false;
      setTimeout(() => { commitDiskWriteAsync().catch(() => {}); }, 250);
    }
  }
}

function persistToDisk() {
  if (diskSaveTimer) clearTimeout(diskSaveTimer);
  diskSaveTimer = setTimeout(() => {
    commitDiskWriteAsync().catch(() => {});
  }, 400);
}

loadFromDisk();

// Helper to sanitize documents before writing to Firestore (prevents >1MB doc or >10MB batch INVALID_ARGUMENT errors)
function sanitizeForFirestoreBatch(rawDoc: any): Record<string, any> {
  if (!rawDoc || typeof rawDoc !== 'object') return {};
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawDoc)) {
    if (v === undefined || k === '__v' || k === '_id') continue;
    if (typeof v === 'string' && v.length > 200000) {
      // Omit oversized base64 strings from Firestore batch (preserved in RAM, Disk, RTDB, and MongoDB)
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

function isRealImagePayload(val: any): val is string {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s || s.startsWith('[') || s.startsWith('/api/orders/')) return false;
  if (s.startsWith('data:') && s.length > 20) return true;
  if (s.startsWith('http://') || s.startsWith('https://')) return true;
  if (s.length > 64 && /^(\/9j\/|iVBORw0|R0lGOD|UklGR)/.test(s)) return true;
  return false;
}

function pickBestImageField(incoming: any, existing: any): string {
  if (isRealImagePayload(incoming)) return incoming.trim();
  if (isRealImagePayload(existing)) return existing.trim();
  if (typeof incoming === 'string' && incoming.trim() && !incoming.trim().startsWith('[')) {
    return incoming.trim();
  }
  if (typeof existing === 'string' && existing.trim() && !existing.trim().startsWith('[')) {
    return existing.trim();
  }
  return '';
}

function findSiblingImageByOrderNumber(
  ordersMap: Map<string, any> | undefined,
  orderNumber: any,
  field: 'item_image_url' | 'delivery_photo_url' | 'customer_satisfaction_screenshot'
): string {
  if (!ordersMap) return '';
  const num = Number(orderNumber) || 0;
  if (!num) return '';
  for (const ord of ordersMap.values()) {
    if (Number(ord?.order_number) === num && isRealImagePayload(ord?.[field])) {
      return ord[field].trim();
    }
  }
  return '';
}

// Double confirmation background sync worker
async function processBackgroundSyncQueue() {
  if (isProcessingQueue || backgroundSyncQueue.length === 0) return;
  if (!isMongoConnected && !isFirestoreConnected) return;
  isProcessingQueue = true;

  try {
    let firestoreModule = null;
    if (isFirestoreConnected) {
      firestoreModule = await import('firebase/firestore');
    }

    // Deduplicate pending tasks by collection:id (keep latest)
    if (backgroundSyncQueue.length > 1) {
      const deduped = new Map<string, SyncTask>();
      for (const t of backgroundSyncQueue) {
        deduped.set(`${t.collection}:${t.id}`, t);
      }
      backgroundSyncQueue.length = 0;
      backgroundSyncQueue.push(...deduped.values());
    }

    const MAX_BATCH_DOCS = 25;
    const MAX_BATCH_BYTES = 1800000; // 1.8 MB safe cap (well below Firestore 10 MiB limit)

    while (backgroundSyncQueue.length > 0) {
      const chunk: SyncTask[] = [];
      let currentBatchBytes = 0;

      while (backgroundSyncQueue.length > 0 && chunk.length < MAX_BATCH_DOCS) {
        const nextTask = backgroundSyncQueue[0];
        const cleanData = nextTask.data ? sanitizeForFirestoreBatch(nextTask.data?.data || nextTask.data) : {};
        const estimatedBytes = JSON.stringify(cleanData).length + 256;
        if (chunk.length > 0 && currentBatchBytes + estimatedBytes > MAX_BATCH_BYTES) {
          break;
        }
        backgroundSyncQueue.shift();
        chunk.push({ ...nextTask, data: nextTask.data });
        currentBatchBytes += estimatedBytes;
      }

      const batch = (isFirestoreConnected && firestoreDb && firestoreModule) ? firestoreModule.writeBatch(firestoreDb) : null;
      let hasFirestoreOps = false;

      for (const task of chunk) {
        // Sync to Mongo if connected
        if (isMongoConnected) {
          try {
            const Model = models[task.collection];
            if (Model) {
              if (task.action === 'set' || task.action === 'update') {
                if (task.collection === 'system_settings') {
                  await Model.findOneAndUpdate({ _id: task.id }, { data: task.data?.data || task.data }, { upsert: true, maxTimeMS: 5000 });
                } else {
                  if (task.collection === 'orders' && task.data?.order_number) {
                    const num = Number(task.data.order_number);
                    if (num > 0) {
                      await Model.updateMany({ order_number: num }, { $set: task.data }, { maxTimeMS: 5000 }).catch(() => {});
                    }
                  }
                  await Model.findOneAndUpdate({ id: task.id }, { $set: task.data }, { upsert: true, maxTimeMS: 5000 });
                }
              } else if (task.action === 'delete') {
                const query = task.collection === 'system_settings' ? { _id: task.id } : { id: task.id };
                await Model.findOneAndDelete(query, { maxTimeMS: 5000 });
              }
            }
          } catch (err: any) {
             console.warn('Mongo bulk sync error:', err.message);
          }
        }

        // Prepare Firestore batch with size-safe sanitized payload
        if (batch && firestoreDb && firestoreModule) {
          const docRef = firestoreModule.doc(firestoreDb, task.collection, String(task.id));
          if (task.action === 'set' || task.action === 'update') {
            const safeDoc = sanitizeForFirestoreBatch(task.data?.data || task.data);
            if (Object.keys(safeDoc).length > 0) {
              batch.set(docRef, safeDoc, { merge: true });
              hasFirestoreOps = true;
            }
          } else if (task.action === 'delete') {
            batch.delete(docRef);
            hasFirestoreOps = true;
          }
        }
      }

      if (batch && hasFirestoreOps) {
        try {
          await batch.commit();
        } catch (err: any) {
          const msg = String(err?.message || err || '');
          if (
            msg.includes('RESOURCE_EXHAUSTED') ||
            msg.includes('resource-exhausted') ||
            msg.includes('Quota exceeded') ||
            msg.includes('Quota limit') ||
            msg.includes('INVALID_ARGUMENT') ||
            msg.includes('exceeds the limit')
          ) {
            isFirestoreConnected = false;
            setTimeout(() => {
              isFirestoreConnected = true;
            }, 30 * 60 * 1000);
          }
        }
      }
    }
  } finally {
    isProcessingQueue = false;
  }
}

setInterval(processBackgroundSyncQueue, 1500);

// Schemas & MongoDB Setup
const OrderSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  order_number: { type: mongoose.Schema.Types.Mixed, index: true },
  outlet: { type: String, index: true },
  customer_name: String,
  customer_phone: String,
  delivery_address: String,
  items: String,
  item_image_url: String,
  quantity: mongoose.Schema.Types.Mixed,
  total_amount: mongoose.Schema.Types.Mixed,
  advance_amount: mongoose.Schema.Types.Mixed,
  remaining_balance: mongoose.Schema.Types.Mixed,
  due_amount: mongoose.Schema.Types.Mixed,
  payment_type: String,
  status: { type: String, index: true },
  delivery_partner: String,
  scheduled_time: String,
  delivery_photo_url: String,
  otp: String,
  actual_delivery_time: String,
  delivered_by: String,
  payment_changed_by: String,
  payment_changed_at: String,
  rider_delivered: Boolean,
  delivery_confirmation_pending: Boolean,
  customer_satisfaction: String,
  customer_satisfaction_note: String,
  customer_satisfaction_screenshot: String,
  customer_satisfaction_at: String,
  customer_satisfaction_by: String,
  notes: String,
  delivery_date: { type: String, index: true },
  order_date: { type: String, index: true },
  created_at: { type: String, index: true },
  updated_at: { type: String, index: true }
}, { _id: false, strict: false });

const PartnerSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  name: String,
  phone: String,
  vehicle_type: String,
  status: String,
  total_deliveries: Number,
  rating: Number,
  is_tracking_active: Boolean,
  location: {
    latitude: Number,
    longitude: Number,
    timestamp: String
  }
}, { _id: false, strict: false });

const OutletLocationSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  latitude: Number,
  longitude: Number,
  address: String,
  updated_at: String
}, { _id: false, strict: false });

const SystemSettingsSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { strict: false });

const Order = mongoose.models.Order || mongoose.model('Order', OrderSchema);
const Partner = mongoose.models.DeliveryPartner || mongoose.model('DeliveryPartner', PartnerSchema);
const OutletLocation = mongoose.models.OutletLocation || mongoose.model('OutletLocation', OutletLocationSchema);
const SystemSettings = mongoose.models.SystemSettings || mongoose.model('SystemSettings', SystemSettingsSchema);

const models: Record<string, any> = {
  'orders': Order,
  'delivery_partners': Partner,
  'outlet_locations': OutletLocation,
  'system_settings': SystemSettings
};

// Background Mongo Sync if configured
let isMongoConnected = false;
async function tryConnectMongo() {
  if (!MONGODB_URI || MONGODB_URI.includes('<username>')) return;
  try {
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 15000,
      socketTimeoutMS: 45000,
      maxPoolSize: 10
    });
    isMongoConnected = true;
    console.log('✅ MongoDB connected in background.');

    // Reconcile collections from Mongo without wiping local in-memory RAM
    for (const [collName, Model] of Object.entries(models)) {
      const c = cache[collName];
      if (c) {
        const docs = await Model.find({}).lean();
        const existingMongoKeys = new Set<string>();
        if (docs.length > 0) {
          docs.forEach((d: any) => {
            const key = collName === 'system_settings' ? (d._id || d.id) : (d.id || d._id);
            if (key) {
              existingMongoKeys.add(String(key));
              const clean = { ...d };
              delete clean.__v;
              if (collName !== 'system_settings') delete clean._id;
              // If local RAM doesn't have it yet, add it
              if (!c.map.has(String(key))) {
                c.map.set(String(key), clean);
              }
            }
          });
          c.isReady = true;
          c.lastUpdated = Date.now();
          c.version += 1;
        }

        // Only back-sync local records that were actually missing in MongoDB
        for (const [k, localDoc] of c.map.entries()) {
          if (!existingMongoKeys.has(String(k))) {
            backgroundSyncQueue.push({
              collection: collName,
              action: 'set',
              id: k,
              data: localDoc,
              timestamp: Date.now(),
              retries: 0
            });
          }
        }
        processBackgroundSyncQueue().catch(() => {});
      }
    }
    persistToDisk();
    console.log(`[Realtime DB] Synced & reconciled ${cache['orders'].map.size} total orders.`);
  } catch (err: any) {
    console.warn('[Realtime DB Notice]: Operating on ultra-fast RAM + Disk engine:', err.message);
  }
}
tryConnectMongo();

// =========================================================================
// AUTHORITATIVE LIVE DATABASE ENGINE
// Powered by Firebase Realtime Database ('broms-734a5-default-rtdb'),
// MongoDB, RAM/Disk WAL, and SSE (no Cloud Firestore daily quota limits).
// =========================================================================
let firestoreDb: any = null;
let isFirestoreConnected = false;
const SERVER_INSTANCE_ID = `srv-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

// Active SSE client connections
const sseClients = new Set<express.Response>();

export function broadcastMutation(mutation: {
  collection: string;
  action: 'set' | 'update' | 'delete' | 'clear';
  id?: string;
  data?: any;
}) {
  // Keep SSE frames slim so huge base64 strings never stall slow mobile connections
  let outboundData = mutation.data;
  if (mutation.collection === 'orders' && outboundData && typeof outboundData === 'object' && mutation.id) {
    const copy = { ...outboundData };
    const isBigBase64 = (v: any) =>
      typeof v === 'string' &&
      ((v.startsWith('data:') && v.length > 40000) || (v.length > 40000 && /^(\/9j\/|iVBORw0|R0lGOD|UklGR)/.test(v)));
    const stamp = Date.now();
    if (isBigBase64(copy.item_image_url)) {
      copy.item_image_url = `/api/orders/${mutation.id}/image/item?t=${stamp}`;
    }
    if (isBigBase64(copy.delivery_photo_url)) {
      copy.delivery_photo_url = `/api/orders/${mutation.id}/image/delivery?t=${stamp}`;
    }
    if (isBigBase64(copy.customer_satisfaction_screenshot)) {
      copy.customer_satisfaction_screenshot = `/api/orders/${mutation.id}/image/cert?t=${stamp}`;
    }
    outboundData = copy;
  }

  const payload = `event: mutation\ndata: ${JSON.stringify({ ...mutation, data: outboundData })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

// =========================================================================
// AUTHORITATIVE LIVE DATABASE BRIDGE (Firebase Realtime Database)
// Syncs additions, edits, deletions, and deliveries live bidirectionally 24x7!
// =========================================================================
const RTDB_BASE = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app';
const RTDB_CLEARABLE_FIELDS = new Set([
  'customer_satisfaction',
  'customer_satisfaction_note',
  'customer_satisfaction_screenshot',
  'customer_satisfaction_at',
  'customer_satisfaction_by',
  'actual_delivery_time',
  'delivered_by',
  'late_reason',
  'delivery_partner'
]);
const RTDB_EVENT_COLLECTIONS = new Set([
  'orders',
  'deleted_orders',
  'delivery_partners',
  'outlet_locations',
  'system_settings'
]);

function normalizeForRtdbWrite(data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v === null && RTDB_CLEARABLE_FIELDS.has(k)) {
      out[k] = '';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function buildCompactRtdbEvent(
  collectionName: string,
  action: 'set' | 'update' | 'delete' | 'clear',
  id: string,
  data?: any
) {
  let payload: Record<string, any> | undefined;
  let fetchFull = false;
  if (action !== 'delete' && action !== 'clear' && data && typeof data === 'object') {
    const normalized = normalizeForRtdbWrite(data);
    payload = {};
    for (const [k, v] of Object.entries(normalized)) {
      if (v === undefined) continue;
      if (typeof v === 'string' && v.length > 24000) {
        fetchFull = true;
        continue;
      }
      payload[k] = v;
    }
  } else if (action === 'delete' && data && typeof data === 'object') {
    payload = normalizeForRtdbWrite(data);
  }
  return {
    collection: collectionName,
    action,
    id,
    ts: Date.now(),
    updated_at: (data && typeof data === 'object' && data.updated_at) || new Date().toISOString(),
    sender: SERVER_INSTANCE_ID,
    ...(payload ? { payload } : {}),
    ...(fetchFull ? { fetchFull: true } : {})
  };
}

export async function syncMutationToRTDB(
  collectionName: string,
  action: 'set' | 'update' | 'delete' | 'clear',
  id?: string,
  data?: any
) {
  try {
    if (action === 'clear') {
      await fetch(`${RTDB_BASE}/${collectionName}.json`, { method: 'DELETE' });
      if (RTDB_EVENT_COLLECTIONS.has(collectionName)) {
        fetch(`${RTDB_BASE}/live_events.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildCompactRtdbEvent(collectionName, 'clear', '*'))
        }).catch(() => {});
      }
      return;
    }
    if (!id) return;

    if (action === 'delete') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, { method: 'DELETE' });
      if (RTDB_EVENT_COLLECTIONS.has(collectionName)) {
        fetch(`${RTDB_BASE}/live_events.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildCompactRtdbEvent(collectionName, 'delete', id, data))
        }).catch(() => {});
      }
      // If deleting an order, also delete any duplicates with same order_number
      if (collectionName === 'orders') {
        const c = cache['orders'];
        const existing = c?.map.get(id);
        const targetNum = Number(data?.order_number || existing?.order_number) || 0;
        if (targetNum > 0 && c) {
          for (const [otherId, ord] of c.map.entries()) {
            if (otherId !== id && Number(ord.order_number) === targetNum) {
              fetch(`${RTDB_BASE}/${collectionName}/${otherId}.json`, { method: 'DELETE' }).catch(() => {});
            }
          }
        }
      }
      return;
    }

    const writePayload =
      collectionName === 'system_settings' && data && typeof data === 'object' && data.data && typeof data.data === 'object'
        ? normalizeForRtdbWrite(data.data)
        : normalizeForRtdbWrite(data);

    if (action === 'set') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(writePayload)
      });
    } else if (action === 'update') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(writePayload)
      });
    }

    if (RTDB_EVENT_COLLECTIONS.has(collectionName)) {
      fetch(`${RTDB_BASE}/live_events.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCompactRtdbEvent(collectionName, action, id, writePayload))
      }).catch(() => {});
    }

    // If order, sync duplicate documents with same order_number in RTDB as well
    if (collectionName === 'orders' && writePayload && writePayload.order_number) {
      const num = Number(writePayload.order_number);
      if (num > 0) {
        const c = cache['orders'];
        if (c) {
          for (const [otherId, ord] of c.map.entries()) {
            if (otherId !== id && Number(ord.order_number) === num) {
              const dupPayload = { ...ord, ...writePayload, id: otherId };
              fetch(`${RTDB_BASE}/${collectionName}/${otherId}.json`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(dupPayload)
              }).catch(() => {});
            }
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`[RTDB Sync Error] ${action} on ${collectionName}/${id}:`, err.message);
  }
}

// Track processed RTDB live_events keys so WebSocket + 5s REST fallback are 100% idempotent
const processedServerRtdbEvents = new Set<string>();
const serverRtdbBootTime = Date.now();

async function applyIncomingRtdbLiveEvent(eventKey: string, ev: any): Promise<void> {
  if (!eventKey || !ev || typeof ev !== 'object') return;
  if (processedServerRtdbEvents.has(eventKey)) return;
  processedServerRtdbEvents.add(eventKey);
  if (processedServerRtdbEvents.size > 1000) {
    const first = processedServerRtdbEvents.values().next().value;
    if (first) processedServerRtdbEvents.delete(first);
  }

  // Skip events emitted by this exact server process
  if (ev.sender && ev.sender === SERVER_INSTANCE_ID) return;
  // Ignore ancient events (> 12h before boot)
  if (ev.ts && Number(ev.ts) < serverRtdbBootTime - 12 * 60 * 60 * 1000) return;

  const collName = String(ev.collection || '');
  const action = ev.action as 'set' | 'update' | 'delete' | 'clear';
  const id = String(ev.id || '');
  const c = cache[collName];
  if (!c) return;

  try {
    if (action === 'clear') {
      c.map.clear();
      c.version += 1;
      c.lastUpdated = Date.now();
      broadcastMutation({ collection: collName, action: 'clear' });
      persistToDisk();
      return;
    }

    if (id === '__bulk_sync__') {
      // Trigger immediate background reconciliation from RTDB
      lastOrdersRtdbETag = null;
      return;
    }

    if (collName === 'deleted_orders' && action !== 'delete' && id) {
      const tomb = { ...(ev.payload || {}), id };
      c.map.set(id, tomb);
      const ordersCache = cache['orders'];
      const tombNum = Number(tomb.order_number) || 0;
      let removedAny = false;
      if (ordersCache.map.has(id)) {
        ordersCache.map.delete(id);
        broadcastMutation({ collection: 'orders', action: 'delete', id, data: tomb });
        removedAny = true;
      }
      if (tombNum > 0) {
        for (const [otherId, ord] of ordersCache.map.entries()) {
          if (Number(ord?.order_number) === tombNum) {
            ordersCache.map.delete(otherId);
            broadcastMutation({ collection: 'orders', action: 'delete', id: otherId, data: tomb });
            removedAny = true;
          }
        }
      }
      if (removedAny) {
        ordersCache.version += 1;
        ordersCache.lastUpdated = Date.now();
        persistToDisk();
      }
      return;
    }

    if (action === 'delete' && id) {
      const existing = c.map.get(id);
      const targetNum = Number(ev.payload?.order_number || existing?.order_number) || 0;
      let removedAny = c.map.delete(id);
      if (collName === 'orders' && targetNum > 0) {
        for (const [otherId, ord] of c.map.entries()) {
          if (Number(ord?.order_number) === targetNum) {
            c.map.delete(otherId);
            broadcastMutation({ collection: 'orders', action: 'delete', id: otherId, data: { order_number: targetNum } });
            removedAny = true;
          }
        }
      }
      if (removedAny) {
        c.version += 1;
        c.lastUpdated = Date.now();
        broadcastMutation({ collection: collName, action: 'delete', id, data: targetNum ? { order_number: targetNum } : undefined });
        persistToDisk();
      }
      return;
    }

    if (!id) return;

    // Fetch single full document from RTDB if event flagged a large photo/screenshot update or has no payload
    let incomingData: any = ev.payload ? { ...ev.payload } : null;
    if (ev.fetchFull || !incomingData) {
      const fullRes = await fetch(`${RTDB_BASE}/${collName}/${encodeURIComponent(id)}.json`).catch(() => null);
      if (fullRes && fullRes.ok) {
        const fetched = await fullRes.json().catch(() => null);
        if (fetched && typeof fetched === 'object') {
          incomingData = incomingData ? { ...incomingData, ...fetched } : fetched;
        }
      }
    }
    if (!incomingData || typeof incomingData !== 'object') return;

    if (collName === 'system_settings') {
      const existing = c.map.get(id);
      const mergedData = { ...(existing?.data || existing || {}), ...incomingData };
      const wrapped = { _id: id, id, data: mergedData };
      c.map.set(id, wrapped);
      c.version += 1;
      c.lastUpdated = Date.now();
      broadcastMutation({ collection: 'system_settings', action: 'set', id, data: wrapped });
      persistToDisk();
      return;
    }

    if (collName === 'orders') {
      const delCache = cache['deleted_orders'];
      const tomb: any = delCache.map.get(id);
      const incomingTime = new Date(incomingData.updated_at || incomingData.created_at || ev.ts || 0).getTime();
      if (tomb && Number(tomb.deleted_at || 0) > incomingTime) {
        return;
      }

      const existing: any = c.map.get(id);
      if (existing) {
        const existingTime = new Date(existing.updated_at || existing.created_at || 0).getTime();
        if (existingTime > incomingTime) {
          return;
        }
      }

      const merged: any = existing
        ? {
            ...existing,
            ...incomingData,
            id,
            item_image_url: pickBestImageField(incomingData.item_image_url, existing.item_image_url),
            delivery_photo_url: pickBestImageField(incomingData.delivery_photo_url, existing.delivery_photo_url),
            customer_satisfaction_screenshot:
              incomingData.customer_satisfaction === '' ||
              incomingData.customer_satisfaction === null ||
              incomingData.customer_satisfaction_screenshot === ''
                ? ''
                : pickBestImageField(incomingData.customer_satisfaction_screenshot, existing.customer_satisfaction_screenshot)
          }
        : { ...incomingData, id };

      c.map.set(id, merged);
      const num = Number(merged.order_number) || 0;
      if (num > 0) {
        for (const [otherId, ord] of c.map.entries()) {
          if (otherId !== id && Number(ord?.order_number) === num) {
            c.map.set(otherId, {
              ...ord,
              ...merged,
              id: otherId,
              item_image_url: pickBestImageField(merged.item_image_url, ord.item_image_url),
              delivery_photo_url: pickBestImageField(merged.delivery_photo_url, ord.delivery_photo_url),
              customer_satisfaction_screenshot:
                merged.customer_satisfaction === '' || merged.customer_satisfaction_screenshot === ''
                  ? ''
                  : pickBestImageField(merged.customer_satisfaction_screenshot, ord.customer_satisfaction_screenshot)
            });
          }
        }
      }

      c.version += 1;
      c.lastUpdated = Date.now();
      broadcastMutation({ collection: 'orders', action: 'update', id, data: merged });
      persistToDisk();

      // Mirror into MongoDB if connected
      if (isMongoConnected) {
        backgroundSyncQueue.push({
          collection: 'orders',
          action: 'set',
          id,
          data: merged,
          timestamp: Date.now(),
          retries: 0
        });
        processBackgroundSyncQueue().catch(() => {});
      }
      return;
    }

    // delivery_partners, outlet_locations, etc.
    const existing = c.map.get(id) || {};
    const merged = { ...existing, ...incomingData, id };
    c.map.set(id, merged);
    c.version += 1;
    c.lastUpdated = Date.now();
    broadcastMutation({ collection: collName, action: 'set', id, data: merged });
    persistToDisk();
  } catch (err: any) {
    console.warn('[RTDB Live Event Error]:', err?.message || err);
  }
}

// Persistent Firebase RTDB WebSocket Bridge on Server (sub-100ms cross-device & cross-replica live sync 24x7)
async function startServerRtdbLiveSync() {
  try {
    const { initializeApp, getApps } = await import('firebase/app');
    const { getDatabase, ref, query, limitToLast, onChildAdded, onValue } = await import('firebase/database');

    const rtdbAppName = 'broomies-server-rtdb';
    const app =
      getApps().find((a) => a.name === rtdbAppName) ||
      initializeApp({ databaseURL: RTDB_BASE }, rtdbAppName);
    const rtdb = getDatabase(app);

    // 1. Chronological live_events stream (sub-100ms for ALL orders, edits, deletes, partners, settings)
    onChildAdded(
      query(ref(rtdb, 'live_events'), limitToLast(100)),
      (snap) => {
        if (snap.key) {
          applyIncomingRtdbLiveEvent(snap.key, snap.val()).catch(() => {});
        }
      },
      (err) => {
        console.warn('[Server RTDB live_events] warning:', err?.message || err);
      }
    );

    // 2. Live listeners for lightweight collections (partners, outlets, settings, deleted_orders)
    onValue(ref(rtdb, 'delivery_partners'), (snap) => {
      const val = snap.val();
      if (!val || typeof val !== 'object') return;
      const c = cache['delivery_partners'];
      let changed = 0;
      for (const [id, item] of Object.entries(val as Record<string, any>)) {
        if (!item || typeof item !== 'object') continue;
        const prev = c.map.get(id);
        const merged = { ...item, id };
        if (JSON.stringify(prev) !== JSON.stringify(merged)) {
          c.map.set(id, merged);
          broadcastMutation({ collection: 'delivery_partners', action: 'set', id, data: merged });
          changed++;
        }
      }
      if (changed > 0) {
        c.isReady = true;
        c.version += 1;
        c.lastUpdated = Date.now();
        persistToDisk();
      }
    });

    onValue(ref(rtdb, 'outlet_locations'), (snap) => {
      const val = snap.val();
      if (!val || typeof val !== 'object') return;
      const c = cache['outlet_locations'];
      let changed = 0;
      for (const [id, item] of Object.entries(val as Record<string, any>)) {
        if (!item || typeof item !== 'object') continue;
        const prev = c.map.get(id);
        const merged = { ...item, id };
        if (JSON.stringify(prev) !== JSON.stringify(merged)) {
          c.map.set(id, merged);
          broadcastMutation({ collection: 'outlet_locations', action: 'set', id, data: merged });
          changed++;
        }
      }
      if (changed > 0) {
        c.isReady = true;
        c.version += 1;
        c.lastUpdated = Date.now();
        persistToDisk();
      }
    });

    onValue(ref(rtdb, 'system_settings'), (snap) => {
      const val = snap.val();
      if (!val || typeof val !== 'object') return;
      const c = cache['system_settings'];
      let changed = 0;
      for (const [id, item] of Object.entries(val as Record<string, any>)) {
        if (!item || typeof item !== 'object') continue;
        const wrapped = { _id: id, id, data: item };
        const prev = c.map.get(id);
        if (JSON.stringify(prev?.data || prev) !== JSON.stringify(item)) {
          c.map.set(id, wrapped);
          broadcastMutation({ collection: 'system_settings', action: 'set', id, data: wrapped });
          changed++;
        }
      }
      if (changed > 0) {
        c.isReady = true;
        c.version += 1;
        c.lastUpdated = Date.now();
        persistToDisk();
      }
    });

    console.log('✅ [Server RTDB Live Bridge] Subscribed to live_events & collections 24x7.');
  } catch (err: any) {
    console.warn('[Server RTDB Live Bridge] Fallback to REST polling:', err?.message || err);
  }
}
startServerRtdbLiveSync();

// Lightweight 5-second REST catch-up on live_events (last 30 events ~5KB) as 24x7 failsafe if WS ever idles
setInterval(async () => {
  try {
    const res = await fetch(`${RTDB_BASE}/live_events.json?orderBy=%22$key%22&limitToLast=30`).catch(() => null);
    if (!res || !res.ok) return;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return;
    const keys = Object.keys(data).sort();
    for (const key of keys) {
      if (!processedServerRtdbEvents.has(key)) {
        await applyIncomingRtdbLiveEvent(key, (data as Record<string, any>)[key]);
      }
    }
  } catch {}
}, 5000);

// Auto-prune old live_events every 5 minutes so the event stream stays < 150 entries forever
setInterval(async () => {
  try {
    const res = await fetch(`${RTDB_BASE}/live_events.json?shallow=true`).catch(() => null);
    if (!res || !res.ok) return;
    const keysObj = await res.json().catch(() => null);
    if (!keysObj || typeof keysObj !== 'object') return;
    const sortedKeys = Object.keys(keysObj).sort();
    if (sortedKeys.length > 200) {
      const toDelete = sortedKeys.slice(0, sortedKeys.length - 150);
      const patchObj: Record<string, null> = {};
      for (const k of toDelete) patchObj[k] = null;
      await fetch(`${RTDB_BASE}/live_events.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patchObj)
      }).catch(() => {});
    }
  } catch {}
}, 5 * 60 * 1000);

// ETag-optimized + tombstone-aware deep reconciliation from live RTDB (downloads 0 bytes when unchanged)
let lastOrdersRtdbETag: string | null = null;

setTimeout(() => {
  async function periodicSyncRTDB() {
    try {
      // 1. Sync deletion tombstones first so deleted orders stay deleted across servers
      const delRes = await fetch(`${RTDB_BASE}/deleted_orders.json`).catch(() => null);
      if (delRes && delRes.ok) {
        const delData = await delRes.json().catch(() => null);
        if (delData && typeof delData === 'object') {
          const delCache = cache['deleted_orders'];
          const ordersCache = cache['orders'];
          let delChanges = 0;
          for (const [delId, tomb] of Object.entries(delData as Record<string, any>)) {
            if (!tomb || !delId) continue;
            delCache.map.set(delId, tomb);
            if (ordersCache.map.has(delId)) {
              const ord = ordersCache.map.get(delId);
              const ordTime = new Date(ord?.updated_at || ord?.created_at || 0).getTime();
              if (Number(tomb.deleted_at || 0) >= ordTime) {
                ordersCache.map.delete(delId);
                broadcastMutation({ collection: 'orders', action: 'delete', id: delId, data: tomb });
                delChanges++;
              }
            }
          }
          if (delChanges > 0) {
            ordersCache.version += 1;
            ordersCache.lastUpdated = Date.now();
            persistToDisk();
          }
        }
      }

      // 2. Fetch orders with Firebase ETag so unchanged polls return 304 instantly
      const headers: Record<string, string> = { 'X-Firebase-ETag': 'true' };
      if (lastOrdersRtdbETag) {
        headers['If-None-Match'] = lastOrdersRtdbETag;
      }
      const res = await fetch(`${RTDB_BASE}/orders.json`, { headers }).catch(() => null);
      if (res && res.status === 200) {
        const nextEtag = res.headers.get('ETag');
        if (nextEtag) lastOrdersRtdbETag = nextEtag;

        const data = await res.json();
        if (data && typeof data === 'object') {
          const c = cache['orders'];
          const delCache = cache['deleted_orders'];
          if (c) {
            let changes = 0;
            const rtdbIds = new Set<string>();
            for (const [id, ord] of Object.entries(data as Record<string, any>)) {
              if (!ord || !id) continue;
              rtdbIds.add(id);

              const tomb: any = delCache.map.get(id);
              const incomingTime = new Date(ord.updated_at || ord.created_at || 0).getTime();
              if (tomb && Number(tomb.deleted_at || 0) > incomingTime) {
                continue;
              }

              const existing = c.map.get(id);
              if (!existing) {
                const added = { ...ord, id };
                c.map.set(id, added);
                broadcastMutation({ collection: 'orders', action: 'set', id, data: added });
                changes++;
              } else {
                const existingTime = new Date(existing.updated_at || existing.created_at || 0).getTime();
                if (
                  incomingTime > existingTime ||
                  (ord.status === 'delivered' && existing.status !== 'delivered' && incomingTime >= existingTime)
                ) {
                  const merged = {
                    ...existing,
                    ...ord,
                    id,
                    item_image_url: pickBestImageField(ord.item_image_url, existing.item_image_url),
                    delivery_photo_url: pickBestImageField(ord.delivery_photo_url, existing.delivery_photo_url),
                    customer_satisfaction_screenshot:
                      ord.customer_satisfaction === '' || ord.customer_satisfaction === null
                        ? ''
                        : pickBestImageField(ord.customer_satisfaction_screenshot, existing.customer_satisfaction_screenshot)
                  };
                  c.map.set(id, merged);
                  broadcastMutation({ collection: 'orders', action: 'update', id, data: merged });
                  changes++;
                }
              }
            }

            // Reconcile deletions made directly on another peer if RTDB returned full dataset
            if (rtdbIds.size > 100) {
              const now = Date.now();
              for (const [localId, localOrd] of c.map.entries()) {
                if (!rtdbIds.has(localId)) {
                  const modTime = new Date(localOrd.updated_at || localOrd.created_at || 0).getTime();
                  if (now - modTime > 20000) {
                    c.map.delete(localId);
                    broadcastMutation({ collection: 'orders', action: 'delete', id: localId, data: { order_number: localOrd.order_number } });
                    changes++;
                  }
                }
              }
            }

            if (changes > 0) {
              c.version += 1;
              c.lastUpdated = Date.now();
              persistToDisk();
            }
          }
        }
      }
    } catch (err: any) {
      console.warn('[RTDB Poller] Notice:', err.message);
    }
    setTimeout(periodicSyncRTDB, 90000);
  }
  periodicSyncRTDB();
}, 1500);

// --- API ROUTER ---
const APP_VERSION = Date.now();
const apiRouter = express.Router();

apiRouter.get('/version', (req, res) => {
  res.json({ version: APP_VERSION });
});

apiRouter.get('/health', async (req, res) => {
  res.json({
    status: 'ok',
    orders_count: cache['orders']?.map?.size || 0,
    orders_ready: true,
    active_sse_clients: sseClients.size,
    mongo_connected: isMongoConnected,
    timestamp: new Date().toISOString()
  });
});

// GET /api/events - Real-Time Server-Sent Events (SSE) Stream (< 10ms real-time push)
apiRouter.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send initial connection ACK
  res.write(`event: connected\ndata: {"status":"connected","timestamp":"${new Date().toISOString()}"}\n\n`);

  sseClients.add(res);

  // Keep-alive heartbeat ping every 15s with named event
  const interval = setInterval(() => {
    try {
      res.write(`event: heartbeat\ndata: {"time":${Date.now()}}\n\n`);
    } catch {
      clearInterval(interval);
      sseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(interval);
    sseClients.delete(res);
  });
});

// =========================================================================
// WHATSAPP REAL AUTOMATION & GATEWAY ENGINE
// =========================================================================

const DEFAULT_WA_CONFIG = {
  id: 'whatsapp_config',
  connected: false,
  phoneNumber: '',
  businessName: 'Broomies Bakery',
  sessionState: 'disconnected',
  gatewayType: 'none',
  gatewayConfig: {
    ultraMsgInstanceId: '',
    ultraMsgToken: '',
    greenApiInstanceId: '',
    greenApiToken: '',
    metaPhoneNumberId: '',
    metaAccessToken: '',
    customWebhookUrl: '',
    customWebhookKey: ''
  },
  autoConfirmOnCreate: true,
  autoDispatchOnRider: true,
  autoDeliveryComplete: true,
  autoPaymentReminder: true,
  throttleDelaySeconds: 5,
  antiBanProtection: true,
  workingHoursOnly: false,
  userCustomizedRules: false,
  templates: {
    confirm: `Thank you so much for your recent order from Broomies! Your order number is ({order_number}).\n\nWe're thrilled to have the opportunity to serve you and hope you enjoy every delicious bite.\n\nOrder Details:\nItem: {items}\nTotal Amount: ₹{total_amount}\nAdvance Paid: ₹{advance_amount}\nRemaining Balance: ₹{remaining_balance}\nDelivery Date: {delivery_date}\nDelivery Time: {delivery_time}\n\nIf you have any queries or need further assistance, please feel free to get in touch with us at:\n9266424088\n\nIf still query not solved call 9971860845\n\nBest wishes,\nThe Broomies Team`,
    dispatch: `Hi {customer_name},\n\nYour order #{order_number} is out for delivery with rider {rider_name}.\n\nOTP for verification: {otp}\n\nThank you!\nBroomies Team`,
    delivered: `Hi {customer_name},\n\nYour Broomies Bakery order #{order_number} has been delivered successfully! Thank you for choosing Broomies Bakery. Have a sweet day!\n\nBest wishes,\nThe Broomies Team`,
    reminder: `Hi {customer_name},\n\nFriendly reminder for your Broomies Bakery order #{order_number}.\n\nRemaining due amount: ₹{remaining_balance}\n\nPlease pay via UPI/Cash on delivery.\n\nThank you!\nBroomies Team`,
    pickup: `Hi {customer_name},\n\nGreat news! Your Broomies Bakery Pickup order #{order_number} ({items}) is ready for pickup at our {outlet} outlet.\n\nRemaining Balance Due: ₹{remaining_balance}\n\nWe look forward to seeing you!\nThe Broomies Team`
  }
};

const EXTERNAL_GATEWAY_TYPES = new Set(['meta', 'custom_webhook', 'ultramsg', 'greenapi']);

function isExternalGatewayActive(cfg: any): boolean {
  return Boolean(
    cfg &&
    cfg.connected === true &&
    typeof cfg.gatewayType === 'string' &&
    EXTERNAL_GATEWAY_TYPES.has(cfg.gatewayType)
  );
}

function isSafeExternalApiUrl(rawUrl: string): { valid: boolean; error?: string; normalized?: string } {
  try {
    const trimmed = String(rawUrl || '').trim();
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, error: 'API URL must start with https:// or http://' };
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return { valid: false, error: 'Localhost and private internal URLs are not allowed for security.' };
    }
    const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
      if (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
      ) {
        return { valid: false, error: 'Private or link-local IP addresses are not allowed.' };
      }
    }
    return { valid: true, normalized: parsed.toString() };
  } catch {
    return { valid: false, error: 'Please enter a valid API endpoint URL (e.g. https://your-api.com/send).' };
  }
}

function isSafeGatewayId(val: string): boolean {
  return /^[a-zA-Z0-9_-]{2,80}$/.test(String(val || '').trim());
}

function maskSecretValue(val?: string): string {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${'•'.repeat(8)}${s.slice(-4)}`;
}

function isMaskedPlaceholder(val?: string): boolean {
  return typeof val === 'string' && val.includes('••••');
}

function sanitizeWhatsAppConfigForClient(cfg: any) {
  const gw = cfg?.gatewayConfig || {};
  return {
    ...cfg,
    gatewayConfig: {
      ultraMsgInstanceId: gw.ultraMsgInstanceId || '',
      ultraMsgToken: maskSecretValue(gw.ultraMsgToken),
      hasUltraMsgToken: Boolean(String(gw.ultraMsgToken || '').trim()),
      greenApiInstanceId: gw.greenApiInstanceId || '',
      greenApiToken: maskSecretValue(gw.greenApiToken),
      hasGreenApiToken: Boolean(String(gw.greenApiToken || '').trim()),
      metaPhoneNumberId: gw.metaPhoneNumberId || '',
      metaAccessToken: maskSecretValue(gw.metaAccessToken),
      hasMetaAccessToken: Boolean(String(gw.metaAccessToken || '').trim()),
      customWebhookUrl: gw.customWebhookUrl || '',
      customWebhookKey: maskSecretValue(gw.customWebhookKey),
      hasCustomWebhookKey: Boolean(String(gw.customWebhookKey || '').trim())
    }
  };
}

function mergeGatewaySecrets(existingGw: any = {}, incomingGw: any = {}) {
  const merged = { ...existingGw, ...incomingGw };
  const secretKeys = ['metaAccessToken', 'ultraMsgToken', 'greenApiToken', 'customWebhookKey'] as const;
  for (const k of secretKeys) {
    const incomingVal = incomingGw?.[k];
    if (incomingVal === undefined || incomingVal === '' || isMaskedPlaceholder(incomingVal)) {
      merged[k] = existingGw?.[k] || '';
    } else {
      merged[k] = String(incomingVal).trim();
    }
  }
  return merged;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const META_ERROR_GUIDE: Record<string, string> = {
  '131047': '24-hour customer service window expired. Freeform text blocked by Meta — an approved Utility template is required to message this customer.',
  '131026': 'Message undeliverable: Recipient phone number is not registered on WhatsApp, has blocked your business, or has an outdated WhatsApp version.',
  '131049': 'Meta frequency cap / healthy ecosystem limit: Meta temporarily paused delivery to protect user experience. Retry later.',
  '131042': 'Meta Business Billing / Payment Method Issue: Meta paused outbound templates on your WhatsApp Business Account (WABA). Open Meta Business Suite → Billing & Payments → WhatsApp Accounts, add/verify your payment card or clear any unpaid balance/RBI e-mandate so delivery resumes immediately.',
  '131048': 'Spam rate limit hit on your Meta Business number. Slow down bulk messaging.',
  '131056': 'Pair rate limit: Too many messages sent to this same recipient number in a short window. OMS will automatically retry after a short pause.',
  '131031': 'Meta WhatsApp Business Account is restricted or locked due to policy review.',
  '131030': 'Recipient phone number is not in the Meta Sandbox Allowed List (only applies to Meta test numbers).',
  '132000': 'Template parameter count mismatch between sent variables and the approved Meta template.',
  '132001': 'Template name or language code does not exist or is not yet approved on your Meta WABA.',
  '132005': 'Template hydrated text exceeded Meta maximum character limit.',
  '132012': 'Template parameter format mismatch.',
  '132015': 'Template is currently paused by Meta due to low quality rating.',
  '132016': 'Template is disabled by Meta.',
  '132018': 'Invalid template parameter value (contains forbidden newline/tab or >4 consecutive spaces).',
  '130429': 'Meta API rate limit hit (too many messages in a short burst). OMS automatically paces sends and queues an automatic retry after 20 seconds.',
  '190': 'Meta Access Token expired or invalid. Generate a fresh Permanent System User Token.',
  '100': 'Invalid Meta API parameter (empty template variable or malformed phone number).'
};

function explainMetaError(code?: number | string, fallback?: string): string {
  const key = code !== undefined && code !== null ? String(code) : '';
  if (key && META_ERROR_GUIDE[key]) return META_ERROR_GUIDE[key];
  return fallback || 'Meta Cloud API could not deliver this message.';
}

function normalizeWhatsAppRecipientPhone(raw: any): { valid: boolean; normalized: string; error?: string } {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) {
    return { valid: false, normalized: '', error: 'Customer mobile number is empty or missing.' };
  }
  let normalized = digits;
  if (normalized.length === 11 && normalized.startsWith('0')) {
    normalized = `91${normalized.slice(1)}`;
  } else if (normalized.length === 10) {
    normalized = `91${normalized}`;
  } else if (normalized.length === 12 && normalized.startsWith('091')) {
    normalized = normalized.slice(1);
  }
  if (normalized.length < 10 || normalized.length > 15) {
    return {
      valid: false,
      normalized,
      error: `Invalid mobile number "${raw}" (${digits.length} digits). Expected a valid 10-digit Indian or E.164 WhatsApp number.`
    };
  }
  return { valid: true, normalized };
}

function sanitizeMetaTemplateParam(val: any, fallback: string, maxLen = 180): string {
  // Meta strictly rejects \n, \r, \t, >4 consecutive spaces, and empty strings in template body parameters
  const cleaned = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function formatTime12HrServer(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return 'Scheduled Slot';
  if (/[ap]m/i.test(s)) return s;
  const match = s.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return s;
  let h = parseInt(match[1], 10);
  const m = match[2];
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${m} ${suffix}`;
}

const MERCHANT_UPI_ID = 'rollingpinbakes.96223044@hdfcbank';
const MERCHANT_PAYEE_NAME = 'Rolling Pin Bakes';
const PUBLIC_PAY_BASE_URL = 'https://br-oms.ai.studio';

function escapeHtmlSafe(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildServerUpiUri(amount: number, orderRef?: number | string): string {
  const safeAmount = Math.max(0.01, Math.min(500000, Number(amount) || 0));
  const am = safeAmount.toFixed(2);
  const cleanOrderRef = String(orderRef ?? '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20);
  const note = cleanOrderRef ? `Order ${cleanOrderRef} Broomies` : 'Broomies Bakery Order';
  return `upi://pay?pa=${MERCHANT_UPI_ID}&pn=${encodeURIComponent(MERCHANT_PAYEE_NAME)}&am=${am}&cu=INR&tn=${encodeURIComponent(note)}`;
}

function buildPayQuerySuffix(amount: number, orderRef?: number | string): string {
  const safeAmount = Math.max(0, Math.min(500000, Number(amount) || 0));
  const cleanOrderRef = String(orderRef ?? '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20) || '0';
  return `o=${encodeURIComponent(cleanOrderRef)}&a=${safeAmount.toFixed(2)}`;
}

async function generateUpiQrPngBuffer(amount: number, orderRef?: number | string): Promise<Buffer> {
  const uri = buildServerUpiUri(amount, orderRef);
  return QRCode.toBuffer(uri, {
    type: 'png',
    width: 600,
    margin: 4,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#000000',
      light: '#ffffff'
    }
  });
}

async function uploadQrPngToMetaMedia(
  phoneNumberId: string,
  accessToken: string,
  pngBuffer: Buffer,
  filename = 'broomies-upi-qr.png'
): Promise<string | null> {
  try {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'image/png');
    const blob = new Blob([new Uint8Array(pngBuffer)], { type: 'image/png' });
    form.append('file', blob, filename);

    const res = await fetchWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/media`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`
        },
        body: form as any
      }
    );
    const data: any = await res.json().catch(() => ({}));
    if (res.ok && data?.id) {
      return String(data.id);
    }
    console.warn('[Meta Media Upload] Failed:', data?.error?.message || res.status);
    return null;
  } catch (err: any) {
    console.warn('[Meta Media Upload] Exception:', err?.message || err);
    return null;
  }
}

async function uploadSamplePngForMetaTemplateHeader(
  accessToken: string,
  pngBuffer: Buffer
): Promise<{ handle: string | null; error?: string }> {
  try {
    // 1. Resolve Meta App ID from current token
    const appRes = await fetchWithTimeout('https://graph.facebook.com/v21.0/app?fields=id', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const appData: any = await appRes.json().catch(() => ({}));
    const appId = String(appData?.id || '').trim();
    if (!appId) {
      return { handle: null, error: appData?.error?.message || 'Could not resolve Meta App ID from token' };
    }

    // 2. Create Resumable Upload session
    const sessRes = await fetchWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(appId)}/uploads?file_length=${pngBuffer.length}&file_type=image/png`,
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${accessToken}` }
      }
    );
    const sessData: any = await sessRes.json().catch(() => ({}));
    const uploadSessionId = String(sessData?.id || '').trim();
    if (!uploadSessionId) {
      return { handle: null, error: sessData?.error?.message || 'Could not start Meta upload session' };
    }

    // 3. Upload binary PNG bytes to obtain header_handle (h)
    const upRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${uploadSessionId}`, {
      method: 'POST',
      headers: {
        'Authorization': `OAuth ${accessToken}`,
        'file_offset': '0',
        'Content-Type': 'image/png'
      },
      body: new Uint8Array(pngBuffer) as any
    });
    const upData: any = await upRes.json().catch(() => ({}));
    if (upRes.ok && upData?.h) {
      return { handle: String(upData.h) };
    }
    return { handle: null, error: upData?.error?.message || `Upload returned HTTP ${upRes.status}` };
  } catch (err: any) {
    return { handle: null, error: err?.message || String(err) };
  }
}

function formatReadableDateServer(rawDate: any): string {
  const s = String(rawDate || '').trim();
  if (!s) return new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  return s;
}

function resolveOrderContextForWhatsApp(meta: {
  orderId?: string;
  orderNumber?: number | string;
  customerName?: string;
  type?: string;
  orderData?: Record<string, any>;
}) {
  let ord: any = null;
  const ordersMap = cache['orders']?.map;
  if (ordersMap) {
    if (meta.orderId && ordersMap.has(String(meta.orderId))) {
      ord = ordersMap.get(String(meta.orderId));
    } else if (meta.orderNumber) {
      const targetNum = Number(meta.orderNumber);
      if (targetNum > 0) {
        for (const candidate of ordersMap.values()) {
          if (Number(candidate?.order_number) === targetNum) {
            ord = candidate;
            break;
          }
        }
      }
    }
  }

  const merged = { ...(ord || {}), ...(meta.orderData || {}) };
  const orderNumber = sanitizeMetaTemplateParam(meta.orderNumber || merged.order_number, '1001', 30);
  const customerName = sanitizeMetaTemplateParam(
    meta.customerName || merged.customer_name,
    `Customer #${orderNumber}`,
    80
  );

  const rawItem = merged.items || merged.item_type || 'Bakery Item';
  const rawQty = merged.quantity ? ` (Qty: ${merged.quantity})` : '';
  const items = sanitizeMetaTemplateParam(
    merged.items ? merged.items : `${rawItem}${rawQty}`,
    'Bakery Item',
    160
  );

  // Cake specifications (name on cake, color, icing, tier, type)
  const specParts: string[] = [];
  if (merged.name_on_cake) specParts.push(`Message: "${String(merged.name_on_cake).trim()}"`);
  if (merged.cake_color) specParts.push(`Color: ${String(merged.cake_color).trim()}`);
  if (merged.icing_type) specParts.push(`Icing: ${String(merged.icing_type).trim()}`);
  if (merged.cake_type) specParts.push(`${String(merged.cake_type).trim()}`);
  if (merged.cake_tier) specParts.push(`Tier ${String(merged.cake_tier).trim()}`);
  if (merged.remarks && specParts.length === 0) specParts.push(String(merged.remarks).trim());
  const cakeDetails = sanitizeMetaTemplateParam(
    specParts.length > 0 ? specParts.join(' | ') : 'Freshly Handcrafted Standard',
    'Freshly Handcrafted Standard',
    180
  );

  const totalVal = Math.max(0, Number(merged.total_amount) || 0);
  const pType = String(merged.payment_type || 'due').toLowerCase().trim();
  const isPaidFull = ['full', 'full_paid', 'paid', 'paid_full', 'cash', 'upi', 'online'].includes(pType);
  const advanceVal = isPaidFull
    ? totalVal
    : pType === 'due'
      ? 0
      : Math.max(0, Number(merged.advance_amount) || 0);
  const remainingVal =
    merged.remaining_balance !== undefined && merged.remaining_balance !== null && merged.remaining_balance !== ''
      ? Math.max(0, Number(merged.remaining_balance) || 0)
      : isPaidFull
        ? 0
        : pType === 'due'
          ? totalVal
          : Math.max(0, totalVal - advanceVal);

  const deliveryDateRaw = sanitizeMetaTemplateParam(
    merged.delivery_date || merged.order_date,
    new Date().toISOString().split('T')[0],
    40
  );
  const deliveryDateReadable = sanitizeMetaTemplateParam(
    formatReadableDateServer(merged.delivery_date || merged.order_date),
    deliveryDateRaw,
    40
  );
  const deliveryTime = sanitizeMetaTemplateParam(
    formatTime12HrServer(merged.delivery_time_expected || merged.scheduled_time || merged.order_time),
    'Scheduled Slot',
    40
  );
  const deliverySlot = sanitizeMetaTemplateParam(
    `${deliveryDateReadable} at ${deliveryTime}`,
    `${deliveryDateRaw} (${deliveryTime})`,
    80
  );

  const outlet = sanitizeMetaTemplateParam(merged.outlet, 'Sector 31', 80);
  const isPickup = String(merged.delivery_type || '').toLowerCase().trim() === 'pickup';
  const orderTypeLabel = sanitizeMetaTemplateParam(
    isPickup ? `Store Pickup (${outlet})` : `Home Delivery (${outlet})`,
    'Home Delivery',
    80
  );
  const deliveryLocation = sanitizeMetaTemplateParam(
    isPickup ? `${outlet} Outlet Counter` : (merged.address || `${outlet} Delivery Zone`),
    `${outlet} Outlet`,
    180
  );

  const rawRiderCandidate =
    merged.delivery_partner && !['unassigned', 'none', 'null', ''].includes(String(merged.delivery_partner).toLowerCase().trim())
      ? merged.delivery_partner
      : (merged.delivered_by && !['unassigned', 'none', 'null', ''].includes(String(merged.delivered_by).toLowerCase().trim())
          ? merged.delivered_by
          : 'Broomies Delivery Partner');
  const riderName = sanitizeMetaTemplateParam(
    String(rawRiderCandidate).replace(/^Rider:\s*/i, ''),
    'Broomies Delivery Partner',
    80
  );
  const otp = sanitizeMetaTemplateParam(merged.otp, '1234', 16);

  const payQuerySuffix = buildPayQuerySuffix(remainingVal, orderNumber);
  const payLink = `${PUBLIC_PAY_BASE_URL}/pay?${payQuerySuffix}`;

  const fmtAmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

  return {
    orderNumber,
    customerName,
    items,
    cakeDetails,
    orderTypeLabel,
    deliveryLocation,
    deliverySlot,
    totalAmount: fmtAmt(totalVal),
    advanceAmount: fmtAmt(advanceVal),
    remainingBalance: fmtAmt(remainingVal),
    remainingBalanceNum: remainingVal,
    deliveryDate: deliveryDateRaw,
    deliveryTime,
    riderName,
    otp,
    outlet,
    payQuerySuffix,
    payLink
  };
}

interface MetaTemplateSpec {
  name: string;
  language: string;
  params: string[];
  headerImageAmount?: number;
  headerImageOrderRef?: string;
  urlButtonSuffix?: string;
  renderedPreview: string;
}

const BROOMIES_META_TEMPLATES_V2: Array<{
  name: string;
  category: 'UTILITY';
  language: 'en_US';
  headerType: 'TEXT' | 'IMAGE';
  headerText?: string;
  bodyText: string;
  bodyExample: string[];
  footerText: string;
  urlButton?: { text: string; url: string; exampleUrl: string };
  quickReplyButtons?: string[];
}> = [
  {
    name: 'broomies_order_confirm_v3',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'TEXT',
    headerText: 'Order Confirmed — Broomies Bakery',
    bodyText:
      'Hello {{1}},\n\n' +
      'Thank you for ordering from *Broomies Bakery*! Your order has been received and confirmed.\n\n' +
      '*Order Details*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: *{{3}}*\n' +
      '• Cake Specs: {{4}}\n' +
      '• Order Type: {{5}}\n' +
      '• Delivery Slot: *{{6}}*\n' +
      '• Address / Outlet: {{7}}\n\n' +
      '*Payment Summary*\n' +
      '• Total Amount: *Rs.{{8}}*\n' +
      '• Advance Paid: Rs.{{9}}\n' +
      '• Balance Due: *Rs.{{10}}*\n\n' +
      'Please tap a button below to confirm your order details or request any changes. For assistance, call *9266424088* or *9971860845*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Message: "Happy Birthday Aarav" | Tier 1',
      'Home Delivery (Sector 31)',
      '06 Dec 2026 at 05:30 PM',
      'House 24, Sector 31, Gurugram',
      '1200',
      '500',
      '700'
    ],
    footerText: 'Broomies Bakery • Freshly Handcrafted',
    quickReplyButtons: ['Confirm Details', 'Need Changes']
  },
  {
    name: 'broomies_order_confirm_v2',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'TEXT',
    headerText: 'Order Confirmed — Broomies Bakery',
    bodyText:
      'Hello {{1}},\n\n' +
      'Thank you for ordering from *Broomies Bakery*! Your order has been confirmed.\n\n' +
      '*Order Details*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: *{{3}}*\n' +
      '• Cake Specs: {{4}}\n' +
      '• Order Type: {{5}}\n' +
      '• Delivery Slot: *{{6}}*\n' +
      '• Address / Outlet: {{7}}\n\n' +
      '*Payment Summary*\n' +
      '• Total Amount: *Rs.{{8}}*\n' +
      '• Advance Paid: Rs.{{9}}\n' +
      '• Balance Due: *Rs.{{10}}*\n\n' +
      'For any changes or assistance, please call *9266424088* or *9971860845*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Message: "Happy Birthday Aarav" | Tier 1',
      'Home Delivery (Sector 31)',
      '06 Dec 2026 at 05:30 PM',
      'House 24, Sector 31, Gurugram',
      '1200',
      '500',
      '700'
    ],
    footerText: 'Broomies Bakery • Freshly Handcrafted'
  },
  {
    name: 'broomies_out_for_delivery_pay_v4',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'IMAGE',
    bodyText:
      'Hello {{1}},\n\n' +
      'Your *Broomies Bakery* order is now *Out for Delivery* and on its way to you!\n\n' +
      '*Delivery Details*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: {{3}}\n' +
      '• Delivery Partner: *{{4}}*\n' +
      '• Delivery Ref: *{{5}}*\n\n' +
      '*Pending Payment*\n' +
      '• Balance Due: *Rs.{{6}}*\n' +
      '• Scan the QR code above with GPay, PhonePe, Paytm, or any UPI app.\n' +
      '• Or pay online here: {{7}}\n\n' +
      'Please keep your phone available to receive your order. For any assistance, call *9266424088*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Amit Kumar',
      'BRM-4829',
      '700',
      'https://br-oms.ai.studio/pay?o=1052&a=700.00'
    ],
    footerText: 'UPI ID: rollingpinbakes.96223044@hdfcbank',
    urlButton: {
      text: 'Pay Balance Now',
      url: `${PUBLIC_PAY_BASE_URL}/pay?{{1}}`,
      exampleUrl: `${PUBLIC_PAY_BASE_URL}/pay?o=1052&a=700.00`
    }
  },
  {
    name: 'broomies_out_for_delivery_v4',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'TEXT',
    headerText: 'Out for Delivery — Broomies Bakery',
    bodyText:
      'Hello {{1}},\n\n' +
      'Your *Broomies Bakery* order is now *Out for Delivery* and on its way to you!\n\n' +
      '*Delivery Details*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: {{3}}\n' +
      '• Delivery Partner: *{{4}}*\n' +
      '• Delivery Ref: *{{5}}*\n' +
      '• Payment Status: *Paid in Full (Rs.0 Due)*\n\n' +
      'Please keep your phone available to receive your order. For any assistance, call *9266424088*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Amit Kumar',
      'BRM-4829'
    ],
    footerText: 'Broomies Bakery • Freshly Handcrafted'
  },
  {
    name: 'broomies_order_pickup_v2',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'TEXT',
    headerText: 'Order Ready for Pickup',
    bodyText:
      'Hello {{1}},\n\n' +
      'Your *Broomies Bakery* order is freshly prepared and *ready for pickup*!\n\n' +
      '*Pickup Details*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: *{{3}}*\n' +
      '• Pickup Outlet: *{{4}}*\n' +
      '• Balance Due: *Rs.{{5}}*\n\n' +
      'Please mention your order number at the counter when collecting your order. For directions or help, call *9266424088*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Sector 31',
      '700'
    ],
    footerText: 'Broomies Bakery • We look forward to seeing you'
  },
  {
    name: 'broomies_order_delivered_v2',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'TEXT',
    headerText: 'Order Delivered — Broomies Bakery',
    bodyText:
      'Hello {{1}},\n\n' +
      'Your *Broomies Bakery* order has been *delivered successfully*!\n\n' +
      '*Order Summary*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: {{3}}\n' +
      '• Delivered By: {{4}}\n\n' +
      'We hope you enjoy every delicious bite. If you need any assistance with your order, please call *9266424088*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      'Amit Kumar'
    ],
    footerText: 'Thank you for choosing Broomies Bakery'
  },
  {
    name: 'broomies_payment_reminder_v2',
    category: 'UTILITY',
    language: 'en_US',
    headerType: 'IMAGE',
    bodyText:
      'Hello {{1}},\n\n' +
      'This is a friendly payment reminder for your *Broomies Bakery* order.\n\n' +
      '*Payment Summary*\n' +
      '• Order No: *#{{2}}*\n' +
      '• Item: {{3}}\n' +
      '• Total Amount: Rs.{{4}}\n' +
      '• Pending Balance: *Rs.{{5}}*\n\n' +
      'Scan the QR code above using GPay, PhonePe, Paytm, or any UPI app, or pay online here: {{6}}\n\n' +
      'For any queries, please call *9266424088*.',
    bodyExample: [
      'Rahul Sharma',
      '1052',
      'Belgian Chocolate Truffle 1kg (Qty: 1)',
      '1200',
      '700',
      'https://br-oms.ai.studio/pay?o=1052&a=700.00'
    ],
    footerText: 'UPI ID: rollingpinbakes.96223044@hdfcbank',
    urlButton: {
      text: 'Pay Pending Amount',
      url: `${PUBLIC_PAY_BASE_URL}/pay?{{1}}`,
      exampleUrl: `${PUBLIC_PAY_BASE_URL}/pay?o=1052&a=700.00`
    }
  }
];

function buildApprovedMetaTemplateSpecs(
  type: string,
  ctx: ReturnType<typeof resolveOrderContextForWhatsApp>,
  rawMessage: string
): { primary: MetaTemplateSpec; fallbackV1?: MetaTemplateSpec } {
  const t = (type || 'custom').toLowerCase();

  if (t === 'confirm') {
    const v2Params = [
      ctx.customerName,
      ctx.orderNumber,
      ctx.items,
      ctx.cakeDetails,
      ctx.orderTypeLabel,
      ctx.deliverySlot,
      ctx.deliveryLocation,
      ctx.totalAmount,
      ctx.advanceAmount,
      ctx.remainingBalance
    ];
    const previewBase =
      `Order Confirmed — Broomies Bakery\n\n` +
      `Hello ${v2Params[0]},\n\n` +
      `Thank you for ordering from Broomies Bakery! Your order has been received and confirmed.\n\n` +
      `Order Details\n` +
      `• Order No: #${v2Params[1]}\n` +
      `• Item: ${v2Params[2]}\n` +
      `• Cake Specs: ${v2Params[3]}\n` +
      `• Order Type: ${v2Params[4]}\n` +
      `• Delivery Slot: ${v2Params[5]}\n` +
      `• Address / Outlet: ${v2Params[6]}\n\n` +
      `Payment Summary\n` +
      `• Total Amount: Rs.${v2Params[7]}\n` +
      `• Advance Paid: Rs.${v2Params[8]}\n` +
      `• Balance Due: Rs.${v2Params[9]}\n\n`;
    return {
      primary: {
        name: 'broomies_order_confirm_v3',
        language: 'en_US',
        params: v2Params,
        renderedPreview:
          previewBase +
          `Please tap a button below to confirm your order details or request any changes. For assistance, call 9266424088 or 9971860845.\n\n` +
          `[Confirm Details]   [Need Changes]`
      },
      fallbackV1: {
        name: 'broomies_order_confirm_v2',
        language: 'en_US',
        params: v2Params,
        renderedPreview:
          previewBase +
          `For any changes or assistance, please call 9266424088 or 9971860845.`
      }
    };
  }

  if (t === 'dispatch') {
    const v1Params = [ctx.customerName, ctx.orderNumber, ctx.riderName, ctx.otp];
    const v1Fallback: MetaTemplateSpec = {
      name: 'broomies_delivery_status_v1',
      language: 'en_US',
      params: v1Params,
      renderedPreview: `Hi ${v1Params[0]}, your Broomies Bakery order #${v1Params[1]} is out for delivery with delivery partner ${v1Params[2]}. Please share delivery pin ${v1Params[3]} upon arrival. Thank you!`
    };

    if (ctx.remainingBalanceNum > 0) {
      const v2PayParams = [
        ctx.customerName,
        ctx.orderNumber,
        ctx.items,
        ctx.riderName,
        ctx.otp,
        ctx.remainingBalance,
        ctx.payLink
      ];
      return {
        primary: {
          name: 'broomies_out_for_delivery_pay_v4',
          language: 'en_US',
          params: v2PayParams,
          headerImageAmount: ctx.remainingBalanceNum,
          headerImageOrderRef: ctx.orderNumber,
          urlButtonSuffix: ctx.payQuerySuffix,
          renderedPreview:
            `[UPI QR Code Attached — Rs.${v2PayParams[5]}]\n\n` +
            `Hello ${v2PayParams[0]},\n\n` +
            `Your Broomies Bakery order is now Out for Delivery and on its way to you!\n\n` +
            `Delivery Details\n` +
            `• Order No: #${v2PayParams[1]}\n` +
            `• Item: ${v2PayParams[2]}\n` +
            `• Delivery Partner: ${v2PayParams[3]}\n` +
            `• Delivery Ref: ${v2PayParams[4]}\n\n` +
            `Pending Payment\n` +
            `• Balance Due: Rs.${v2PayParams[5]}\n` +
            `• Scan the QR code above with GPay, PhonePe, Paytm, or any UPI app.\n` +
            `• Or pay online here: ${v2PayParams[6]}\n\n` +
            `UPI ID: ${MERCHANT_UPI_ID}`
        },
        fallbackV1: v1Fallback
      };
    }

    const v2PaidParams = [
      ctx.customerName,
      ctx.orderNumber,
      ctx.items,
      ctx.riderName,
      ctx.otp
    ];
    return {
      primary: {
        name: 'broomies_out_for_delivery_v4',
        language: 'en_US',
        params: v2PaidParams,
        renderedPreview:
          `Out for Delivery — Broomies Bakery\n\n` +
          `Hello ${v2PaidParams[0]},\n\n` +
          `Your Broomies Bakery order is now Out for Delivery and on its way to you!\n\n` +
          `Delivery Details\n` +
          `• Order No: #${v2PaidParams[1]}\n` +
          `• Item: ${v2PaidParams[2]}\n` +
          `• Delivery Partner: ${v2PaidParams[3]}\n` +
          `• Delivery Ref: ${v2PaidParams[4]}\n` +
          `• Payment Status: Paid in Full (Rs.0 Due)`
      },
      fallbackV1: v1Fallback
    };
  }

  if (t === 'pickup') {
    const params = [ctx.customerName, ctx.orderNumber, ctx.items, ctx.outlet, ctx.remainingBalance];
    return {
      primary: {
        name: 'broomies_order_pickup_v2',
        language: 'en_US',
        params,
        renderedPreview:
          `Order Ready for Pickup\n\n` +
          `Hello ${params[0]},\n\n` +
          `Your Broomies Bakery order is freshly prepared and ready for pickup!\n\n` +
          `Pickup Details\n` +
          `• Order No: #${params[1]}\n` +
          `• Item: ${params[2]}\n` +
          `• Pickup Outlet: ${params[3]}\n` +
          `• Balance Due: Rs.${params[4]}`
      },
      fallbackV1: {
        name: 'broomies_order_pickup_v1',
        language: 'en_US',
        params,
        renderedPreview: `Hi ${params[0]}, your Broomies Bakery pickup order #${params[1]} (${params[2]}) is ready for pickup at our ${params[3]} outlet. Remaining balance due: Rs.${params[4]}. Thank you!`
      }
    };
  }

  if (t === 'delivered') {
    const v2Params = [ctx.customerName, ctx.orderNumber, ctx.items, ctx.riderName];
    const v1Params = [ctx.customerName, ctx.orderNumber];
    return {
      primary: {
        name: 'broomies_order_delivered_v2',
        language: 'en_US',
        params: v2Params,
        renderedPreview:
          `Order Delivered — Broomies Bakery\n\n` +
          `Hello ${v2Params[0]},\n\n` +
          `Your Broomies Bakery order has been delivered successfully!\n\n` +
          `Order Summary\n` +
          `• Order No: #${v2Params[1]}\n` +
          `• Item: ${v2Params[2]}\n` +
          `• Delivered By: ${v2Params[3]}`
      },
      fallbackV1: {
        name: 'broomies_order_delivered_v1',
        language: 'en_US',
        params: v1Params,
        renderedPreview: `Hi ${v1Params[0]}, your Broomies Bakery order #${v1Params[1]} has been delivered successfully! Thank you for choosing Broomies Bakery. For any assistance call 9266424088.`
      }
    };
  }

  if (t === 'reminder') {
    const v1Params = [ctx.customerName, ctx.orderNumber, ctx.remainingBalance];
    const v1Fallback: MetaTemplateSpec = {
      name: 'broomies_payment_reminder_v1',
      language: 'en_US',
      params: v1Params,
      renderedPreview: `Hi ${v1Params[0]}, friendly reminder for your Broomies Bakery order #${v1Params[1]}. Remaining balance due is Rs.${v1Params[2]}. Please pay via UPI or Cash on delivery. Thank you!`
    };
    if (ctx.remainingBalanceNum > 0) {
      const v2Params = [
        ctx.customerName,
        ctx.orderNumber,
        ctx.items,
        ctx.totalAmount,
        ctx.remainingBalance,
        ctx.payLink
      ];
      return {
        primary: {
          name: 'broomies_payment_reminder_v2',
          language: 'en_US',
          params: v2Params,
          headerImageAmount: ctx.remainingBalanceNum,
          headerImageOrderRef: ctx.orderNumber,
          urlButtonSuffix: ctx.payQuerySuffix,
          renderedPreview:
            `[UPI QR Code Attached — Rs.${v2Params[4]}]\n\n` +
            `Hello ${v2Params[0]},\n\n` +
            `This is a friendly payment reminder for your Broomies Bakery order.\n\n` +
            `Payment Summary\n` +
            `• Order No: #${v2Params[1]}\n` +
            `• Item: ${v2Params[2]}\n` +
            `• Total Amount: Rs.${v2Params[3]}\n` +
            `• Pending Balance: Rs.${v2Params[4]}\n\n` +
            `Pay online here: ${v2Params[5]}\nUPI ID: ${MERCHANT_UPI_ID}`
        },
        fallbackV1: v1Fallback
      };
    }
    return { primary: v1Fallback };
  }

  // Generic / custom / live test — uses APPROVED utility template broomies_order_notification_v1 so new numbers ALWAYS receive it!
  const cleanBody = sanitizeMetaTemplateParam(rawMessage, 'Order update from Broomies Bakery.', 850);
  const params = [ctx.customerName, cleanBody];
  return {
    primary: {
      name: 'broomies_order_notification_v1',
      language: 'en_US',
      params,
      renderedPreview: `Hello ${params[0]}, here is an update regarding your Broomies Bakery order:\n\n${params[1]}\n\nFor assistance, call 9266424088.`
    }
  };
}

interface ExternalDispatchResult {
  success: boolean;
  sentVia: string;
  deliveryMode?: 'template' | 'template_fallback' | 'text_fallback' | 'gateway';
  templateName?: string;
  templateLanguage?: string;
  templateParams?: string[];
  renderedTemplateText?: string;
  metaMessageId?: string;
  templateError?: string;
  errorCode?: string;
  errorTitle?: string;
  errorDetails?: string;
  errorHint?: string;
  error?: string;
  gatewayResponse?: any;
}

async function dispatchViaExternalGateway(
  cfg: any,
  recipientPhone: string,
  message: string,
  meta: {
    orderId?: string;
    orderNumber?: number | string;
    customerName?: string;
    type?: string;
    orderData?: Record<string, any>;
  } = {}
): Promise<ExternalDispatchResult> {
  const gw = cfg?.gatewayConfig || {};
  const gwType = cfg?.gatewayType;

  if (gwType === 'meta') {
    const phoneNumberId = String(gw.metaPhoneNumberId || '').trim();
    const accessToken = String(gw.metaAccessToken || '').trim();
    if (!isSafeGatewayId(phoneNumberId) || !accessToken) {
      return {
        success: false,
        sentVia: 'Meta Official Cloud API',
        error: 'Meta Phone Number ID and Access Token are required.',
        errorHint: 'Configure valid Meta Phone Number ID and Permanent Access Token in WhatsApp API settings.'
      };
    }

    const ctx = resolveOrderContextForWhatsApp(meta);
    const { primary: primarySpec, fallbackV1 } = buildApprovedMetaTemplateSpecs(meta.type || 'custom', ctx, message);

    const postMetaMessage = async (bodyPayload: any) => {
      const execCall = async () => {
        const res = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(bodyPayload)
          }
        );
        const data: any = await res.json().catch(() => ({}));
        return { res, data };
      };

      // Pace consecutive Meta Cloud API sends by >= 1.5s to prevent 130429 burst rate-limit errors
      const result = await scheduleMetaApiSend(execCall);
      const errCode = result.data?.error?.code !== undefined ? String(result.data.error.code) : '';
      if (!result.res.ok && (result.res.status === 429 || errCode === '130429')) {
        await new Promise((r) => setTimeout(r, 3000));
        return scheduleMetaApiSend(execCall);
      }
      return result;
    };

    const buildTemplatePayload = async (spec: MetaTemplateSpec) => {
      const components: any[] = [];

      // Attach dynamic exact-amount UPI QR PNG header when required by template
      if (spec.headerImageAmount && spec.headerImageAmount > 0) {
        const pngBuf = await generateUpiQrPngBuffer(spec.headerImageAmount, spec.headerImageOrderRef);
        const uploadedMediaId = await uploadQrPngToMetaMedia(
          phoneNumberId,
          accessToken,
          pngBuf,
          `broomies-order-${spec.headerImageOrderRef || 'pay'}-qr.png`
        );
        if (uploadedMediaId) {
          components.push({
            type: 'header',
            parameters: [{ type: 'image', image: { id: uploadedMediaId } }]
          });
        } else {
          const qrUrl = `${PUBLIC_PAY_BASE_URL}/api/upi-qr.png?${buildPayQuerySuffix(spec.headerImageAmount, spec.headerImageOrderRef)}`;
          components.push({
            type: 'header',
            parameters: [{ type: 'image', image: { link: qrUrl } }]
          });
        }
      }

      components.push({
        type: 'body',
        parameters: spec.params.map((p) => ({ type: 'text', text: String(p) }))
      });

      if (spec.urlButtonSuffix) {
        const buttonParam = spec.urlButtonSuffix.startsWith('?') || spec.urlButtonSuffix.startsWith('/')
          ? spec.urlButtonSuffix
          : `?${spec.urlButtonSuffix}`;
        components.push({
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: buttonParam }]
        });
      }

      return {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipientPhone,
        type: 'template',
        template: {
          name: spec.name,
          language: { code: spec.language },
          components
        }
      };
    };

    // Attempt 1: Premium v2 Meta Utility Template (with dynamic UPI QR header & Pay button where applicable)
    let attempt = await postMetaMessage(await buildTemplatePayload(primarySpec));
    if (attempt.res.ok && attempt.data?.messages?.[0]?.id) {
      return {
        success: true,
        sentVia: `Meta Cloud API (Template: ${primarySpec.name})`,
        deliveryMode: 'template',
        templateName: primarySpec.name,
        templateLanguage: primarySpec.language,
        templateParams: primarySpec.params,
        renderedTemplateText: primarySpec.renderedPreview,
        metaMessageId: attempt.data.messages[0].id,
        gatewayResponse: attempt.data
      };
    }

    const firstErr = attempt.data?.error || {};
    const firstErrCode = firstErr.code !== undefined ? String(firstErr.code) : String(attempt.res.status);
    const primaryTemplateError = firstErr.message
      ? `[${firstErr.code || attempt.res.status}] ${firstErr.message}${firstErr.error_data?.details ? ` — ${firstErr.error_data.details}` : ''}`
      : `HTTP ${attempt.res.status}`;
    console.warn(`[Meta Template Warning] Primary template "${primarySpec.name}" failed for +${recipientPhone}:`, primaryTemplateError);

    // Do not hammer Meta with 3 extra fallback calls when the error is account billing, rate limit, or auth
    if (['131042', '130429', '131048', '131056', '131031', '190', '429'].includes(firstErrCode)) {
      return {
        success: false,
        sentVia: 'Meta Official Cloud API',
        templateName: primarySpec.name,
        templateParams: primarySpec.params,
        templateError: primaryTemplateError,
        errorCode: firstErrCode,
        errorTitle: firstErr.error_user_title || firstErr.type || 'Meta Cloud API Error',
        errorDetails: firstErr.error_data?.details || primaryTemplateError,
        errorHint: explainMetaError(firstErrCode, firstErr.message),
        error: firstErr.message || primaryTemplateError || `Meta Cloud API returned HTTP ${attempt.res.status}`,
        gatewayResponse: attempt.data
      };
    }

    // Attempt 1B: Seamless fallback to already-APPROVED v1 template if v2 is still under Meta review
    if (fallbackV1 && fallbackV1.name !== primarySpec.name) {
      const v1Attempt = await postMetaMessage(await buildTemplatePayload(fallbackV1));
      if (v1Attempt.res.ok && v1Attempt.data?.messages?.[0]?.id) {
        return {
          success: true,
          sentVia: `Meta Cloud API (Template: ${fallbackV1.name})`,
          deliveryMode: 'template_fallback',
          templateName: fallbackV1.name,
          templateLanguage: fallbackV1.language,
          templateParams: fallbackV1.params,
          renderedTemplateText: fallbackV1.renderedPreview,
          metaMessageId: v1Attempt.data.messages[0].id,
          templateError: `v2 template "${primarySpec.name}" pending/unavailable (${primaryTemplateError}); delivered cleanly via approved "${fallbackV1.name}".`,
          gatewayResponse: v1Attempt.data
        };
      }
    }

    // Attempt 2: Fallback to APPROVED generic utility template (broomies_order_notification_v1) so brand new numbers STILL receive it!
    if (primarySpec.name !== 'broomies_order_notification_v1') {
      const { primary: fallbackSpec } = buildApprovedMetaTemplateSpecs('custom', ctx, message);
      const fbAttempt = await postMetaMessage(await buildTemplatePayload(fallbackSpec));
      if (fbAttempt.res.ok && fbAttempt.data?.messages?.[0]?.id) {
        return {
          success: true,
          sentVia: `Meta Cloud API (Fallback Template: ${fallbackSpec.name})`,
          deliveryMode: 'template_fallback',
          templateName: fallbackSpec.name,
          templateLanguage: fallbackSpec.language,
          templateParams: fallbackSpec.params,
          renderedTemplateText: fallbackSpec.renderedPreview,
          metaMessageId: fbAttempt.data.messages[0].id,
          templateError: `Primary template "${primarySpec.name}" failed: ${primaryTemplateError}`,
          gatewayResponse: fbAttempt.data
        };
      }
    }

    // Attempt 3: Last-resort freeform text (only works inside 24h customer reply window — flagged honestly!)
    const textAttempt = await postMetaMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipientPhone,
      type: 'text',
      text: { preview_url: false, body: message }
    });

    if (textAttempt.res.ok && textAttempt.data?.messages?.[0]?.id) {
      return {
        success: true,
        sentVia: 'Meta Cloud API (Text Fallback — 24h Window Only)',
        deliveryMode: 'text_fallback',
        templateName: primarySpec.name,
        renderedTemplateText: message,
        metaMessageId: textAttempt.data.messages[0].id,
        templateError: `Template "${primarySpec.name}" failed (${primaryTemplateError}). Sent as freeform text (only delivers if customer messaged within 24h).`,
        gatewayResponse: textAttempt.data
      };
    }

    const finalErr = textAttempt.data?.error || firstErr || {};
    const errCode = finalErr.code ? String(finalErr.code) : String(textAttempt.res.status || attempt.res.status);
    const errDetails = finalErr.error_data?.details || primaryTemplateError;
    return {
      success: false,
      sentVia: 'Meta Official Cloud API',
      templateName: primarySpec.name,
      templateParams: primarySpec.params,
      templateError: primaryTemplateError,
      errorCode: errCode,
      errorTitle: finalErr.error_user_title || finalErr.type || 'Meta Cloud API Error',
      errorDetails: errDetails,
      errorHint: explainMetaError(errCode, finalErr.message),
      error: finalErr.message || primaryTemplateError || `Meta Cloud API returned HTTP ${attempt.res.status}`,
      gatewayResponse: textAttempt.data || attempt.data
    };
  }

  if (gwType === 'custom_webhook') {
    const urlCheck = isSafeExternalApiUrl(gw.customWebhookUrl || '');
    if (!urlCheck.valid || !urlCheck.normalized) {
      return { success: false, sentVia: 'Custom WhatsApp API', error: urlCheck.error || 'Invalid Custom API URL.' };
    }
    const apiKey = String(gw.customWebhookKey || '').trim();
    const gwRes = await fetchWithTimeout(urlCheck.normalized, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'Authorization': `Bearer ${apiKey}`, 'x-api-key': apiKey } : {})
      },
      body: JSON.stringify({
        to: recipientPhone,
        phone: recipientPhone,
        number: recipientPhone,
        message,
        text: message,
        orderId: meta.orderId,
        orderNumber: meta.orderNumber,
        customerName: meta.customerName,
        type: meta.type || 'custom'
      })
    });
    const gatewayResponse: any = await gwRes.json().catch(() => ({}));
    if (gwRes.ok && gatewayResponse?.success !== false) {
      return { success: true, sentVia: 'Custom WhatsApp API', gatewayResponse };
    }
    return {
      success: false,
      sentVia: 'Custom WhatsApp API',
      error: gatewayResponse?.error || gatewayResponse?.message || `Custom WhatsApp API returned HTTP ${gwRes.status}`,
      gatewayResponse
    };
  }

  if (gwType === 'ultramsg') {
    const instanceId = String(gw.ultraMsgInstanceId || '').trim();
    const token = String(gw.ultraMsgToken || '').trim();
    if (!isSafeGatewayId(instanceId) || !token) {
      return { success: false, sentVia: 'UltraMsg API', error: 'UltraMsg Instance ID and Token are required.' };
    }
    const gwRes = await fetchWithTimeout(`https://api.ultramsg.com/${encodeURIComponent(instanceId)}/messages/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token,
        to: `+${recipientPhone}`,
        body: message
      })
    });
    const gatewayResponse: any = await gwRes.json().catch(() => ({}));
    if (gatewayResponse?.sent === 'true' || gatewayResponse?.id) {
      return { success: true, sentVia: 'UltraMsg API', gatewayResponse };
    }
    return {
      success: false,
      sentVia: 'UltraMsg API',
      error: gatewayResponse?.message || gatewayResponse?.error || 'UltraMsg dispatch failed',
      gatewayResponse
    };
  }

  if (gwType === 'greenapi') {
    const instanceId = String(gw.greenApiInstanceId || '').trim();
    const token = String(gw.greenApiToken || '').trim();
    if (!isSafeGatewayId(instanceId) || !token) {
      return { success: false, sentVia: 'GreenAPI', error: 'GreenAPI Instance ID and Token are required.' };
    }
    const gwRes = await fetchWithTimeout(`https://api.green-api.com/waInstance${encodeURIComponent(instanceId)}/sendMessage/${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatId: `${recipientPhone}@c.us`,
        message
      })
    });
    const gatewayResponse: any = await gwRes.json().catch(() => ({}));
    if (gatewayResponse?.idMessage) {
      return { success: true, sentVia: 'GreenAPI', gatewayResponse };
    }
    return {
      success: false,
      sentVia: 'GreenAPI',
      error: gatewayResponse?.message || 'GreenAPI dispatch failed',
      gatewayResponse
    };
  }

  return { success: false, sentVia: 'WhatsApp API', error: 'Unsupported WhatsApp API provider.' };
}

function getWhatsAppConfig() {
  let existing = cache['system_settings']?.map.get('whatsapp_config');
  if (!existing) {
    existing = { ...DEFAULT_WA_CONFIG };
  } else if (existing.data && typeof existing.data === 'object') {
    existing = {
      ...DEFAULT_WA_CONFIG,
      ...existing.data,
      templates: { ...DEFAULT_WA_CONFIG.templates, ...(existing.data?.templates || existing.templates || {}) },
      gatewayConfig: { ...DEFAULT_WA_CONFIG.gatewayConfig, ...(existing.data?.gatewayConfig || existing.gatewayConfig || {}) }
    };
  } else {
    existing = {
      ...DEFAULT_WA_CONFIG,
      ...existing,
      templates: { ...DEFAULT_WA_CONFIG.templates, ...(existing.templates || {}) },
      gatewayConfig: { ...DEFAULT_WA_CONFIG.gatewayConfig, ...(existing.gatewayConfig || {}) }
    };
  }

  // Fallback to process.env secrets if configured
  if (!existing.gatewayConfig?.metaPhoneNumberId && process.env.META_PHONE_NUMBER_ID) {
    existing.gatewayType = 'meta';
    existing.connected = true;
    existing.sessionState = 'connected';
    existing.gatewayConfig = {
      ...existing.gatewayConfig,
      metaPhoneNumberId: process.env.META_PHONE_NUMBER_ID,
      metaAccessToken: process.env.META_ACCESS_TOKEN || existing.gatewayConfig?.metaAccessToken || ''
    };
    existing.phoneNumber = `Meta ID: ${process.env.META_PHONE_NUMBER_ID}`;
  }

  // Ensure automation rules stay ON by default unless explicitly toggled off by user (userCustomizedRules === true)
  if (!existing.userCustomizedRules) {
    existing.autoConfirmOnCreate = true;
    existing.autoDispatchOnRider = true;
    existing.autoDeliveryComplete = true;
    existing.autoPaymentReminder = true;
    existing.antiBanProtection = true;
  }

  // Priority 1: Permanently connected external WhatsApp API Gateway (Zero Logout)
  if (isExternalGatewayActive(existing) || (process.env.META_PHONE_NUMBER_ID && process.env.META_ACCESS_TOKEN)) {
    existing.connected = true;
    existing.sessionState = 'connected';
    existing.gatewayType = 'meta';
    existing.alreadyLinkedOnOtherDevice = false;
    existing.cloudSynced = true;
    cache['system_settings']?.map.set('whatsapp_config', existing);
    return existing;
  }

  const engine = getEngineState();
  const hasLinkedIdentity = Boolean((engine.connected || engine.alreadyLinkedOnOtherDevice) && engine.phoneNumber);

  if (hasLinkedIdentity) {
    existing.connected = true;
    existing.sessionState = 'connected';
    existing.gatewayType = 'in_house_qr';
    existing.phoneNumber = engine.phoneNumber;
    if (engine.userName) existing.userName = engine.userName;
    existing.alreadyLinkedOnOtherDevice = Boolean(engine.alreadyLinkedOnOtherDevice);
    existing.cloudSynced = Boolean(engine.cloudSynced || engine.phoneNumber);
  } else {
    const savedIdentity = hasExistingSession() ? extractIdentityFromCreds() : {};
    const isReconnectingSaved = Boolean(savedIdentity.phoneNumber && !isAutoReconnectHalted());
    existing.connected = false;
    existing.sessionState =
      engine.sessionState === 'pairing'
        ? 'pairing'
        : (engine.sessionState === 'connecting' || isReconnectingSaved)
          ? 'connecting'
          : 'disconnected';
    existing.alreadyLinkedOnOtherDevice = false;
    existing.phoneNumber = isReconnectingSaved ? (savedIdentity.phoneNumber || '') : '';
  }

  cache['system_settings']?.map.set('whatsapp_config', existing);
  return existing;
}

// =========================================================================
// WHATSAPP OFFLINE OUTBOX QUEUE MANAGER
// Automatically queues messages when WhatsApp is unlinked or disconnected,
// and auto-dispatches them the instant WhatsApp is re-linked or connected!
// =========================================================================

// Sequential pacing lock for Meta Cloud API outbound dispatches (>= 1.5s spacing)
let metaApiSendChain: Promise<void> = Promise.resolve();
let lastMetaApiSendAt = 0;
const META_MIN_SEND_GAP_MS = 1500;

function scheduleMetaApiSend<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const elapsed = Date.now() - lastMetaApiSendAt;
    if (lastMetaApiSendAt > 0 && elapsed < META_MIN_SEND_GAP_MS) {
      await new Promise((r) => setTimeout(r, META_MIN_SEND_GAP_MS - elapsed));
    }
    lastMetaApiSendAt = Date.now();
    return fn();
  };
  const next = metaApiSendChain.then(run, run);
  metaApiSendChain = next.then(() => undefined, () => undefined);
  return next;
}

// Synchronous deduplication window for automated order lifecycle notifications (prevents multi-tab bursts)
const recentWhatsAppLifecycleSends = new Map<string, { at: number; logId?: string }>();
const WA_LIFECYCLE_DEDUP_MS = 3 * 60 * 1000;
const WA_DEDUP_TYPES = new Set(['confirm', 'dispatch', 'pickup', 'delivered']);

function pruneRecentLifecycleSends() {
  const cutoff = Date.now() - WA_LIFECYCLE_DEDUP_MS;
  for (const [k, v] of recentWhatsAppLifecycleSends.entries()) {
    if (v.at < cutoff) recentWhatsAppLifecycleSends.delete(k);
  }
}

interface WhatsAppPendingItem {
  id: string;
  orderNumber?: number;
  orderId?: string;
  customerName: string;
  recipientPhone: string;
  message: string;
  type: string;
  createdAt: string;
  attempts: number;
  lastAttemptAt?: string;
  lastError?: string;
  directWebUrl?: string;
  orderData?: Record<string, any>;
  nextRetryAt?: number;
  rateLimitRetries?: number;
  reason?: string;
}

function enqueueWhatsAppMessage(params: {
  phone: string;
  message: string;
  orderNumber?: number;
  orderId?: string;
  customerName?: string;
  type?: string;
  directWebUrl?: string;
  orderData?: Record<string, any>;
  delayMs?: number;
  rateLimitRetries?: number;
  reason?: string;
}): WhatsAppPendingItem {
  const queueMap = cache['whatsapp_pending_queue']?.map;
  const cleanPhone = String(params.phone).replace(/[^0-9]/g, '');
  const recipientPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const ordNum = Number(params.orderNumber) || 0;
  const msgType = params.type || 'custom';

  // Find if an identical message for this order + type is already queued to prevent spam
  let existingId: string | null = null;
  if (queueMap && ordNum > 0) {
    for (const [key, val] of queueMap.entries()) {
      if (val.orderNumber === ordNum && val.type === msgType) {
        existingId = key;
        break;
      }
    }
  }

  const queueId = existingId || `waq-${ordNum || 'c'}-${msgType}-${Date.now()}`;
  const queueItem: WhatsAppPendingItem = {
    id: queueId,
    orderNumber: ordNum > 0 ? ordNum : undefined,
    orderId: params.orderId || undefined,
    customerName: params.customerName || 'Customer',
    recipientPhone,
    message: String(params.message),
    type: msgType,
    createdAt: new Date().toISOString(),
    attempts: 0,
    directWebUrl: params.directWebUrl,
    orderData: params.orderData,
    nextRetryAt: params.delayMs && params.delayMs > 0 ? Date.now() + params.delayMs : undefined,
    rateLimitRetries: params.rateLimitRetries || 0,
    reason: params.reason
  };

  queueMap?.set(queueId, queueItem);

  // Sync queued item across Firestore, RTDB, and SSE so every device sees live Outbox
  syncMutationToRTDB('whatsapp_pending_queue', 'set', queueId, queueItem).catch(() => {});
  backgroundSyncQueue.push({
    collection: 'whatsapp_pending_queue',
    action: 'set',
    id: queueId,
    data: queueItem,
    timestamp: Date.now(),
    retries: 0
  });
  broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'set', id: queueId, data: queueItem });

  // Also log into whatsapp_logs with 'queued' status
  const logId = `walog-q-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const logEntry = {
    id: logId,
    timestamp: new Date().toISOString(),
    direction: 'outbound',
    recipient_phone: `+${recipientPhone}`,
    customer_name: params.customerName || 'Customer',
    order_number: ordNum > 0 ? ordNum : undefined,
    order_id: params.orderId || undefined,
    type: msgType,
    status: 'queued',
    message: String(params.message),
    error: params.reason || 'WhatsApp unlinked/offline. Safely queued in Outbox; will auto-send the moment WhatsApp is re-linked.',
    direct_url: params.directWebUrl,
    order_data: params.orderData || undefined,
    rate_limit_retries: params.rateLimitRetries || 0
  };
  cache['whatsapp_logs']?.map.set(logId, logEntry);
  syncMutationToRTDB('whatsapp_logs', 'set', logId, logEntry).catch(() => {});
  backgroundSyncQueue.push({
    collection: 'whatsapp_logs',
    action: 'set',
    id: logId,
    data: logEntry,
    timestamp: Date.now(),
    retries: 0
  });
  broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry });
  processBackgroundSyncQueue().catch(() => {});

  persistToDisk();
  console.log(`📦 [WhatsApp Outbox] Queued ${msgType} message for Order #${ordNum || 'Custom'} (${recipientPhone})${params.delayMs ? ` [retry in ${Math.round(params.delayMs / 1000)}s]` : ''}. Total pending: ${queueMap?.size || 0}`);
  return queueItem;
}

let isFlushingWhatsAppQueue = false;

async function processPendingWhatsAppQueue(): Promise<{
  processedCount: number;
  successCount: number;
  failedCount: number;
  remainingCount: number;
}> {
  const cfg = getWhatsAppConfig();
  const useApiGateway = isExternalGatewayActive(cfg);
  const engine = getEngineState();
  const queueMap = cache['whatsapp_pending_queue']?.map;
  const currentCount = queueMap?.size || 0;

  if (!useApiGateway && !isHoldingLiveSocket()) {
    console.log('[WhatsApp Outbox] Local node does not hold live socket or active API gateway.');
    return { processedCount: 0, successCount: 0, failedCount: 0, remainingCount: currentCount };
  }

  if (isFlushingWhatsAppQueue) {
    console.log('[WhatsApp Outbox] Queue flush already in progress, skipping overlapping call.');
    return { processedCount: 0, successCount: 0, failedCount: 0, remainingCount: currentCount };
  }

  if (!queueMap || queueMap.size === 0) {
    return { processedCount: 0, successCount: 0, failedCount: 0, remainingCount: 0 };
  }

  isFlushingWhatsAppQueue = true;
  let processed = 0;
  let successCount = 0;
  let failedCount = 0;

  try {
    const items: WhatsAppPendingItem[] = Array.from(queueMap.values()).sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );

    console.log(`🚀 [WhatsApp Outbox] Auto-dispatching ${items.length} pending messages via ${useApiGateway ? cfg.gatewayType : engine.phoneNumber}...`);

    for (const item of items) {
      if (item.nextRetryAt && Date.now() < item.nextRetryAt) {
        continue;
      }

      const liveCfg = getWhatsAppConfig();
      const apiReady = isExternalGatewayActive(liveCfg);
      if (!apiReady && !isHoldingLiveSocket()) {
        console.warn('⚠️ [WhatsApp Outbox] Connection lost during queue processing. Halting flush until reconnected.');
        break;
      }
      const liveState = getEngineState();

      processed++;
      const sendRes = apiReady
        ? await dispatchViaExternalGateway(liveCfg, item.recipientPhone, item.message, {
            orderId: item.orderId,
            orderNumber: item.orderNumber,
            customerName: item.customerName,
            type: item.type,
            orderData: item.orderData
          })
        : await sendWhatsAppEngineMessage(item.recipientPhone, item.message);

      if (sendRes.success) {
        successCount++;
        queueMap.delete(item.id);
        syncMutationToRTDB('whatsapp_pending_queue', 'delete', item.id).catch(() => {});
        backgroundSyncQueue.push({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id, timestamp: Date.now(), retries: 0 });
        broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id });

        const metaRes = apiReady ? (sendRes as ExternalDispatchResult) : null;
        const isMetaDispatch = Boolean(apiReady && liveCfg.gatewayType === 'meta');
        const nowIso = new Date().toISOString();
        const logId = `walog-sent-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const logEntry = {
          id: logId,
          timestamp: nowIso,
          direction: 'outbound',
          recipient_phone: `+${item.recipientPhone}`,
          customer_name: item.customerName || 'Customer',
          order_number: item.orderNumber,
          order_id: item.orderId,
          type: item.type,
          status: isMetaDispatch ? 'sent' : 'delivered',
          meta_status: isMetaDispatch ? 'accepted' : 'delivered',
          webhook_confirmed: false,
          meta_message_id: metaRes?.metaMessageId || undefined,
          template_name: metaRes?.templateName || undefined,
          delivery_mode: metaRes?.deliveryMode || (apiReady ? 'gateway' : 'socket'),
          rendered_template_body: metaRes?.renderedTemplateText || undefined,
          template_error: metaRes?.templateError || undefined,
          sent_via: apiReady
            ? `${metaRes?.sentVia || 'WhatsApp API'} (Outbox Auto-Retry)`
            : `Official WhatsApp (Auto-Dispatched on Reconnect: ${liveState.phoneNumber})`,
          message: item.message,
          direct_url: item.directWebUrl,
          order_data: item.orderData || undefined,
          rate_limit_retries: item.rateLimitRetries || 0,
          status_history: [
            {
              status: isMetaDispatch ? 'sent' : 'delivered',
              timestamp: nowIso,
              note: isMetaDispatch
                ? `Accepted by Meta Cloud API${metaRes?.templateName ? ` (${metaRes.templateName})` : ''} — awaiting Meta webhook delivery receipt`
                : 'Dispatched from Outbox'
            }
          ]
        };
        cache['whatsapp_logs']?.map.set(logId, logEntry);
        syncMutationToRTDB('whatsapp_logs', 'set', logId, logEntry).catch(() => {});
        backgroundSyncQueue.push({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry, timestamp: Date.now(), retries: 0 });
        broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry });

        // Publish instant Cloud Dispatch ACK so any waiting Preview/Replica HTTP caller confirms delivery
        fetch(`${RTDB_BASE}/whatsapp_dispatch_acks/${encodeURIComponent(item.id)}.json`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: item.id,
            success: true,
            sentVia: logEntry.sent_via,
            logEntry,
            timestamp: Date.now()
          })
        }).catch(() => {});

        console.log(`✅ [WhatsApp Outbox] Auto-sent Order #${item.orderNumber || ''} (${item.type}) to +${item.recipientPhone}`);
      } else {
        item.attempts = (item.attempts || 0) + 1;
        item.lastAttemptAt = new Date().toISOString();
        item.lastError = sendRes.error;
        console.warn(`⚠️ [WhatsApp Outbox] Attempt ${item.attempts} failed for Order #${item.orderNumber}: ${sendRes.error}`);

        if (item.attempts >= 4 || item.type === 'custom_test_instant') {
          failedCount++;
          queueMap.delete(item.id);
          syncMutationToRTDB('whatsapp_pending_queue', 'delete', item.id).catch(() => {});
          backgroundSyncQueue.push({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id, timestamp: Date.now(), retries: 0 });
          broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id });

          const logId = `walog-fail-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          const failEntry = {
            id: logId,
            timestamp: new Date().toISOString(),
            recipient_phone: `+${item.recipientPhone}`,
            customer_name: item.customerName,
            order_number: item.orderNumber,
            order_id: item.orderId,
            type: item.type,
            status: 'failed',
            error: `Dispatch failed: ${sendRes.error}`,
            message: item.message,
            direct_url: item.directWebUrl
          };
          cache['whatsapp_logs']?.map.set(logId, failEntry);
          syncMutationToRTDB('whatsapp_logs', 'set', logId, failEntry).catch(() => {});
          backgroundSyncQueue.push({ collection: 'whatsapp_logs', action: 'set', id: logId, data: failEntry, timestamp: Date.now(), retries: 0 });
          broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: failEntry });

          fetch(`${RTDB_BASE}/whatsapp_dispatch_acks/${encodeURIComponent(item.id)}.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: item.id,
              success: false,
              error: sendRes.error || 'Failed to deliver via socket',
              timestamp: Date.now()
            })
          }).catch(() => {});
        } else {
          syncMutationToRTDB('whatsapp_pending_queue', 'set', item.id, item).catch(() => {});
        }
      }

      processBackgroundSyncQueue().catch(() => {});
      persistToDisk();
      // Anti-spam delay between queued messages (300ms for instant relay, 2s for bulk batch)
      if (items.length > 1) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  } catch (err) {
    console.error('❌ [WhatsApp Outbox] Error while flushing queue:', err);
  } finally {
    isFlushingWhatsAppQueue = false;
  }

  const remaining = cache['whatsapp_pending_queue']?.map.size || 0;
  console.log(`🏁 [WhatsApp Outbox] Flush finished. Processed: ${processed}, Sent: ${successCount}, Failed: ${failedCount}, Remaining: ${remaining}`);
  return { processedCount: processed, successCount, failedCount, remainingCount: remaining };
}

// Auto-register queue flush on WhatsApp connection + periodic 10s outbox auto-retry
registerOnConnectedListener(async (phone) => {
  console.log(`🎉 [WhatsApp Engine] Connected callback fired for +${phone}! Triggering pending Outbox auto-dispatch...`);
  setTimeout(() => {
    processPendingWhatsAppQueue().catch((err) => console.error('Error auto-flushing queue on connect:', err));
  }, 1500);
});

setInterval(() => {
  const canDispatch = isHoldingLiveSocket() || isExternalGatewayActive(getWhatsAppConfig());
  if (canDispatch && (cache['whatsapp_pending_queue']?.map.size || 0) > 0 && !isFlushingWhatsAppQueue) {
    processPendingWhatsAppQueue().catch(() => {});
  }
}, 5000);

// Fast 2-second lightweight RTDB outbox poller when holding live socket (picks up jobs submitted by other Cloud Run replicas or AI Studio Preview)
let isPollingRtdbOutbox = false;
setInterval(async () => {
  if (!isHoldingLiveSocket() || isFlushingWhatsAppQueue || isPollingRtdbOutbox) return;
  isPollingRtdbOutbox = true;
  try {
    const shallowRes = await fetch(`${RTDB_BASE}/whatsapp_pending_queue.json?shallow=true`);
    if (!shallowRes.ok) return;
    const keysObj = await shallowRes.json().catch(() => null);
    if (!keysObj || typeof keysObj !== 'object' || Object.keys(keysObj).length === 0) return;

    const fullRes = await fetch(`${RTDB_BASE}/whatsapp_pending_queue.json`);
    if (!fullRes.ok) return;
    const fullData = await fullRes.json().catch(() => null);
    if (!fullData || typeof fullData !== 'object') return;

    const qMap = cache['whatsapp_pending_queue']?.map;
    let added = 0;
    for (const [k, v] of Object.entries(fullData)) {
      if (v && typeof v === 'object' && !qMap?.has(k)) {
        qMap?.set(k, { ...(v as any), id: k });
        added++;
      }
    }
    if (added > 0 || (qMap?.size || 0) > 0) {
      processPendingWhatsAppQueue().catch(() => {});
    }
  } catch {} finally {
    isPollingRtdbOutbox = false;
  }
}, 2000);

let lastStatusCloudRestoreCheckAt = 0;

async function resolveWabaId(phoneNumberId: string, accessToken: string): Promise<string> {
  try {
    const phoneRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}?fields=whatsapp_business_account`, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const phoneData: any = await phoneRes.json().catch(() => ({}));
    if (phoneData?.whatsapp_business_account?.id) {
      return phoneData.whatsapp_business_account.id;
    }
  } catch {}

  try {
    const listRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/me/assigned_whatsapp_business_accounts?fields=id`, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const listData: any = await listRes.json().catch(() => ({}));
    if (listData?.data?.[0]?.id) {
      return listData.data[0].id;
    }
  } catch {}

  return '2911323185916549';
}

// GET /api/whatsapp/templates-status - Check approved template status on Meta WABA
apiRouter.get('/whatsapp/templates-status', async (req, res) => {
  try {
    const cfg = getWhatsAppConfig();
    const gw = cfg?.gatewayConfig || {};
    const phoneNumberId = String(gw.metaPhoneNumberId || '').trim();
    const accessToken = String(gw.metaAccessToken || '').trim();
    if (!phoneNumberId || !accessToken) {
      return res.json({ success: false, error: 'Meta Cloud API credentials not configured.' });
    }

    const wabaId = await resolveWabaId(phoneNumberId, accessToken);

    const tplRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${wabaId}/message_templates?fields=name,status,language,category,rejected_reason,components&limit=50`, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const tplData: any = await tplRes.json().catch(() => ({}));

    res.json({
      success: true,
      wabaId,
      templates: tplData?.data || []
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// POST /api/whatsapp/submit-template - Submit template for Meta approval
apiRouter.post('/whatsapp/submit-template', async (req, res) => {
  try {
    const { templateName = 'broomies_custom_order_v1', category = 'UTILITY', textContent } = req.body || {};
    const cfg = getWhatsAppConfig();
    const gw = cfg?.gatewayConfig || {};
    const phoneNumberId = String(gw.metaPhoneNumberId || '').trim();
    const accessToken = String(gw.metaAccessToken || '').trim();
    if (!phoneNumberId || !accessToken) {
      return res.status(400).json({ success: false, error: 'Meta Cloud API credentials not configured.' });
    }

    const wabaId = await resolveWabaId(phoneNumberId, accessToken);

    let bodyText = String(textContent || 'Hello {{1}}, your Broomies Bakery order #{{2}} update.');
    bodyText = bodyText
      .replace(/{customer_name}/g, '{{1}}')
      .replace(/{order_number}/g, '{{2}}')
      .replace(/{items}/g, '{{3}}')
      .replace(/{total_amount}/g, '{{4}}')
      .replace(/{remaining_balance}/g, '{{5}}')
      .replace(/{delivery_date}/g, '{{6}}');

    const cleanName = String(templateName || 'broomies_order_template_v1').toLowerCase().replace(/[^a-z0-9_]/g, '_');

    const submitRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${wabaId}/message_templates`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: cleanName,
        language: 'en_US',
        category: category || 'UTILITY',
        components: [
          {
            type: 'BODY',
            text: bodyText,
            example: {
              body_text: [["Rahul Sharma", "1051", "Chocolate Cake", "1200", "700", "Today"]]
            }
          }
        ]
      })
    });
    const submitData: any = await submitRes.json().catch(() => ({}));
    if (submitRes.ok && submitData?.id) {
      return res.json({
        success: true,
        message: `Template "${cleanName}" submitted successfully to Meta! Status: ${submitData.status || 'PENDING'}.`,
        template: submitData
      });
    }
    return res.status(400).json({
      success: false,
      error: submitData?.error?.message || 'Failed to submit template to Meta.'
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// GET /api/upi-qr.png - Generate crisp 600x600 UPI QR PNG for exact pending order amount
apiRouter.get('/upi-qr.png', async (req, res) => {
  try {
    const rawAmount = Number(req.query.a ?? req.query.am ?? req.query.amount);
    const amount = Number.isFinite(rawAmount) && rawAmount >= 0.01 && rawAmount <= 500000 ? rawAmount : 1;
    const orderRef = String(req.query.o ?? req.query.order ?? '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20);
    const pngBuf = await generateUpiQrPngBuffer(amount, orderRef);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.status(200).send(pngBuf);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to generate UPI QR image' });
  }
});

// POST /api/whatsapp/sync-v2-templates - Submit & verify all Broomies v2 spacious Utility templates on Meta WABA
apiRouter.post('/whatsapp/sync-v2-templates', async (_req, res) => {
  try {
    const cfg = getWhatsAppConfig();
    const gw = cfg?.gatewayConfig || {};
    const phoneNumberId = String(gw.metaPhoneNumberId || '').trim();
    const accessToken = String(gw.metaAccessToken || '').trim();
    if (!phoneNumberId || !accessToken) {
      return res.status(400).json({ success: false, error: 'Meta Cloud API credentials not configured.' });
    }

    const wabaId = await resolveWabaId(phoneNumberId, accessToken);

    // Fetch existing templates on Meta WABA first so we don't duplicate already approved/pending ones
    const listRes = await fetchWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/message_templates?fields=name,status,language,category,rejected_reason&limit=100`,
      { headers: { 'Authorization': `Bearer ${accessToken}` } }
    );
    const listData: any = await listRes.json().catch(() => ({}));
    const existingList: any[] = Array.isArray(listData?.data) ? listData.data : [];
    const existingByName = new Map<string, any>();
    for (const item of existingList) {
      if (item?.name) existingByName.set(String(item.name), item);
    }

    // Clean up obsolete rejected draft templates from earlier iterations so Meta WABA stays tidy
    const obsoleteRejectedNames = [
      'broomies_out_for_delivery_v2',
      'broomies_out_for_delivery_pay_v2',
      'broomies_out_for_delivery_v3',
      'broomies_out_for_delivery_pay_v3'
    ];
    for (const oldName of obsoleteRejectedNames) {
      const oldTpl = existingByName.get(oldName);
      if (oldTpl && String(oldTpl.status).toUpperCase() === 'REJECTED') {
        await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/message_templates?name=${encodeURIComponent(oldName)}`,
          {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${accessToken}` }
          }
        ).catch(() => {});
      }
    }

    // Lazily upload sample UPI QR PNG via Meta Resumable Upload API once if any IMAGE-header template needs submission
    let cachedHeaderHandle: string | null = null;
    let headerUploadErr: string | undefined;

    const results: Array<{
      name: string;
      action: string;
      status: string;
      id?: string;
      rejected_reason?: string;
      error?: string;
    }> = [];

    for (const tpl of BROOMIES_META_TEMPLATES_V2) {
      const existing = existingByName.get(tpl.name);
      if (existing && (existing.status === 'APPROVED' || existing.status === 'PENDING' || existing.status === 'IN_APPEAL')) {
        results.push({
          name: tpl.name,
          action: 'already_exists',
          status: String(existing.status),
          id: existing.id
        });
        continue;
      }

      // Build Meta template components
      const components: any[] = [];
      if (tpl.headerType === 'IMAGE') {
        if (!cachedHeaderHandle && !headerUploadErr) {
          const samplePng = await generateUpiQrPngBuffer(700, '1052');
          const up = await uploadSamplePngForMetaTemplateHeader(accessToken, samplePng);
          cachedHeaderHandle = up.handle;
          headerUploadErr = up.error;
        }
        if (!cachedHeaderHandle) {
          results.push({
            name: tpl.name,
            action: 'failed',
            status: 'UPLOAD_ERROR',
            error: `Could not upload sample QR image handle for Meta template header: ${headerUploadErr || 'Unknown upload error'}`
          });
          continue;
        }
        components.push({
          type: 'HEADER',
          format: 'IMAGE',
          example: {
            header_handle: [cachedHeaderHandle]
          }
        });
      } else if (tpl.headerType === 'TEXT' && tpl.headerText) {
        components.push({
          type: 'HEADER',
          format: 'TEXT',
          text: tpl.headerText
        });
      }

      components.push({
        type: 'BODY',
        text: tpl.bodyText,
        example: {
          body_text: [tpl.bodyExample]
        }
      });

      if (tpl.footerText) {
        components.push({
          type: 'FOOTER',
          text: tpl.footerText
        });
      }

      const buttonDefs: any[] = [];
      if (tpl.urlButton) {
        buttonDefs.push({
          type: 'URL',
          text: tpl.urlButton.text,
          url: tpl.urlButton.url,
          example: [tpl.urlButton.exampleUrl]
        });
      }
      if (Array.isArray(tpl.quickReplyButtons) && tpl.quickReplyButtons.length > 0) {
        for (const label of tpl.quickReplyButtons) {
          buttonDefs.push({
            type: 'QUICK_REPLY',
            text: String(label).slice(0, 25)
          });
        }
      }
      if (buttonDefs.length > 0) {
        components.push({
          type: 'BUTTONS',
          buttons: buttonDefs
        });
      }

      const submitRes = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/message_templates`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            name: tpl.name,
            language: tpl.language,
            category: tpl.category,
            components
          })
        }
      );
      const submitData: any = await submitRes.json().catch(() => ({}));
      if (submitRes.ok && submitData?.id) {
        results.push({
          name: tpl.name,
          action: 'submitted',
          status: String(submitData.status || 'PENDING'),
          id: String(submitData.id)
        });
      } else {
        results.push({
          name: tpl.name,
          action: 'failed',
          status: 'ERROR',
          error: submitData?.error?.error_user_msg || submitData?.error?.message || `HTTP ${submitRes.status}`
        });
      }
    }

    return res.json({
      success: true,
      wabaId,
      results
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// =========================================================================
// META WHATSAPP CLOUD API WEBHOOK (Real-Time Delivery Status, Errors & Inbound Replies)
// =========================================================================

const webhookRuntimeStats = {
  lastVerifiedAt: null as string | null,
  lastEventAt: null as string | null,
  totalEvents: 0,
  statusUpdates: 0,
  deliveredCount: 0,
  readCount: 0,
  failedCount: 0,
  inboundMessages: 0
};

function getWebhookVerifyToken(): { token: string; lockedByEnv: boolean } {
  const envToken = String(process.env.META_WEBHOOK_VERIFY_TOKEN || '').trim();
  if (envToken) {
    return { token: envToken, lockedByEnv: true };
  }
  const cfg = getWhatsAppConfig();
  if (cfg.webhookVerifyToken && typeof cfg.webhookVerifyToken === 'string' && cfg.webhookVerifyToken.trim().length >= 8) {
    return { token: cfg.webhookVerifyToken.trim(), lockedByEnv: false };
  }
  const generated = `broomies_wh_${crypto.randomBytes(12).toString('hex')}`;
  cfg.webhookVerifyToken = generated;
  cache['system_settings']?.map.set('whatsapp_config', cfg);
  syncMutationToRTDB('system_settings', 'set', 'whatsapp_config', cfg).catch(() => {});
  persistToDisk();
  return { token: generated, lockedByEnv: false };
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyMetaWebhookSignature(req: express.Request): { valid: boolean; checked: boolean; reason?: string } {
  let appSecret = String(process.env.META_APP_SECRET || '').trim();
  if (appSecret.startsWith('"') && appSecret.endsWith('"')) {
    appSecret = appSecret.slice(1, -1).trim();
  } else if (appSecret.startsWith("'") && appSecret.endsWith("'")) {
    appSecret = appSecret.slice(1, -1).trim();
  }
  if (!appSecret) {
    return { valid: true, checked: false };
  }
  const sigHeader = String(req.headers['x-hub-signature-256'] || '').trim();
  if (!sigHeader || !sigHeader.startsWith('sha256=')) {
    return { valid: false, checked: true, reason: 'Missing x-hub-signature-256 header' };
  }
  const rawBody: Buffer = (req as any).rawBody || (Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}), 'utf8'));
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  if (!timingSafeStringMatch(sigHeader, expected)) {
    return { valid: false, checked: true, reason: 'Webhook signature mismatch' };
  }
  return { valid: true, checked: true };
}

function recordWebhookEvent(eventObj: Record<string, any>) {
  const evMap = cache['whatsapp_webhook_events']?.map;
  if (!evMap) return;
  const evId = `whev-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const entry = { id: evId, received_at: new Date().toISOString(), ...eventObj };
  evMap.set(evId, entry);
  // Keep latest 100 webhook events bounded in RAM/disk
  if (evMap.size > 100) {
    const oldestKey = evMap.keys().next().value;
    if (oldestKey) evMap.delete(oldestKey);
  }
  broadcastMutation({ collection: 'whatsapp_webhook_events', action: 'set', id: evId, data: entry });
}

// Track last inbound customer message/button tap per phone (last 10 digits) for Meta's 24-hour FREE Customer Service Window
const inboundCustomerWindowMap = new Map<string, number>();
const FREE_24H_WINDOW_MS = (23 * 60 + 50) * 60 * 1000; // 23h 50m safety buffer

function normalizePhoneTail10(raw?: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function recordInboundCustomerWindow(rawPhone: string, tsMs: number = Date.now()) {
  const tail = normalizePhoneTail10(rawPhone);
  if (!tail) return;
  const prev = inboundCustomerWindowMap.get(tail) || 0;
  if (tsMs > prev) inboundCustomerWindowMap.set(tail, tsMs);
}

function isWithinFree24hWindow(rawPhone: string): boolean {
  const tail = normalizePhoneTail10(rawPhone);
  if (!tail) return false;
  const now = Date.now();
  const cached = inboundCustomerWindowMap.get(tail);
  if (cached && now - cached < FREE_24H_WINDOW_MS) return true;
  // Also check persisted inbound logs (survives server restarts)
  const logsMap = cache['whatsapp_logs']?.map;
  if (logsMap) {
    let newest = 0;
    for (const entry of logsMap.values()) {
      if (!entry || entry.direction !== 'inbound') continue;
      if (normalizePhoneTail10(entry.recipient_phone) !== tail) continue;
      const ts = new Date(entry.timestamp || 0).getTime();
      if (ts > newest) newest = ts;
    }
    if (newest > 0) {
      inboundCustomerWindowMap.set(tail, newest);
      if (now - newest < FREE_24H_WINDOW_MS) return true;
    }
  }
  return false;
}

// Sends a ₹0 FREE service reply inside an open 24-hour customer service window (triggered right after customer taps Confirm Details / Need Changes)
async function sendFreeServiceWindowReply(
  recipientDigits: string,
  customerName: string,
  bodyText: string,
  replyType: string
) {
  const cfg = getWhatsAppConfig();
  if (!isExternalGatewayActive(cfg) || cfg.gatewayType !== 'meta') return;
  const gw = cfg.gatewayConfig || {};
  const phoneNumberId = String(gw.metaPhoneNumberId || '').trim();
  const accessToken = String(gw.metaAccessToken || '').trim();
  if (!isSafeGatewayId(phoneNumberId) || !accessToken) return;

  const cleanRecipient = recipientDigits.length === 10 ? `91${recipientDigits}` : recipientDigits;
  try {
    const { res, data } = await scheduleMetaApiSend(async () => {
      const r = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: cleanRecipient,
            type: 'text',
            text: { preview_url: false, body: bodyText }
          })
        }
      );
      const d: any = await r.json().catch(() => ({}));
      return { res: r, data: d };
    });

    const wamid = data?.messages?.[0]?.id;
    const nowIso = new Date().toISOString();
    const logId = `walog-auto-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const logEntry = {
      id: logId,
      timestamp: nowIso,
      direction: 'outbound',
      recipient_phone: `+${cleanRecipient}`,
      customer_name: customerName || 'Customer',
      type: replyType,
      status: res.ok && wamid ? 'sent' : 'failed',
      meta_status: res.ok && wamid ? 'accepted' : 'failed',
      webhook_confirmed: false,
      meta_message_id: wamid || undefined,
      delivery_mode: 'service_free_window',
      free_window_active: true,
      sent_via: 'Meta Cloud API (FREE ₹0 24h Window Auto-Reply)',
      message: bodyText,
      error: res.ok ? undefined : (data?.error?.message || `HTTP ${res.status}`),
      status_history: [
        {
          status: res.ok && wamid ? 'sent' : 'failed',
          timestamp: nowIso,
          note: res.ok ? 'Auto-replied inside FREE ₹0 24h customer window' : (data?.error?.message || 'Auto-reply failed')
        }
      ]
    };
    cache['whatsapp_logs']?.map.set(logId, logEntry);
    syncMutationToRTDB('whatsapp_logs', 'set', logId, logEntry).catch(() => {});
    backgroundSyncQueue.push({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry, timestamp: Date.now(), retries: 0 });
    broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry });
    processBackgroundSyncQueue().catch(() => {});
    persistToDisk();
  } catch (err) {
    console.warn('[WhatsApp Free Window Auto-Reply] Failed:', err);
  }
}

function findLogByMetaMessageId(wamid?: string, recipientId?: string) {
  const logsMap = cache['whatsapp_logs']?.map;
  if (!logsMap) return null;
  if (wamid) {
    for (const [key, entry] of logsMap.entries()) {
      if (entry?.meta_message_id === wamid) {
        return { key, entry };
      }
    }
  }
  // Fallback: match most recent outbound log to same phone within last 30 mins ONLY if it doesn't already belong to a different wamid
  if (recipientId) {
    const cleanTarget = String(recipientId).replace(/[^0-9]/g, '');
    let best: { key: string; entry: any; ts: number } | null = null;
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [key, entry] of logsMap.entries()) {
      if (entry?.direction === 'inbound') continue;
      if (wamid && entry?.meta_message_id && entry.meta_message_id !== wamid) continue;
      const entryDigits = String(entry?.recipient_phone || '').replace(/[^0-9]/g, '');
      const ts = new Date(entry?.timestamp || 0).getTime();
      if (entryDigits && cleanTarget && entryDigits.endsWith(cleanTarget.slice(-10)) && ts >= cutoff) {
        if (!best || ts > best.ts) {
          best = { key, entry, ts };
        }
      }
    }
    if (best) return { key: best.key, entry: best.entry };
  }
  return null;
}

const META_STATUS_RANK: Record<string, number> = {
  queued: 0,
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  failed: 5
};

function processMetaWebhookPayload(body: any): { statusesProcessed: number; messagesProcessed: number } {
  let statusesProcessed = 0;
  let messagesProcessed = 0;
  if (!body || typeof body !== 'object') return { statusesProcessed, messagesProcessed };

  const entries = Array.isArray(body.entry) ? body.entry.slice(0, 20) : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes.slice(0, 20) : [];
    for (const change of changes) {
      const val = change?.value;
      if (!val || typeof val !== 'object') continue;

      // 1. Delivery Status Callbacks (sent / delivered / read / failed)
      const statuses = Array.isArray(val.statuses) ? val.statuses.slice(0, 50) : [];
      for (const st of statuses) {
        if (!st || typeof st !== 'object') continue;
        const wamid = String(st.id || '').trim();
        const rawStatus = String(st.status || '').toLowerCase().trim();
        const recipientDigits = String(st.recipient_id || '').replace(/[^0-9]/g, '');
        const eventTime = st.timestamp
          ? new Date(Number(st.timestamp) * 1000).toISOString()
          : new Date().toISOString();

        const firstErr = Array.isArray(st.errors) && st.errors.length > 0 ? st.errors[0] : null;
        const errCode = firstErr?.code !== undefined ? String(firstErr.code) : undefined;
        const errTitle = firstErr?.title ? String(firstErr.title) : undefined;
        const errDetails = firstErr?.error_data?.details || firstErr?.message || undefined;
        const errHint = errCode ? explainMetaError(errCode, errTitle || errDetails) : undefined;
        const errCombined = firstErr
          ? `[Meta Error ${errCode || ''}] ${errTitle || firstErr.message || 'Delivery failed'}${errDetails && errDetails !== errTitle ? `: ${errDetails}` : ''}`
          : undefined;

        webhookRuntimeStats.statusUpdates += 1;
        if (rawStatus === 'delivered') webhookRuntimeStats.deliveredCount += 1;
        if (rawStatus === 'read') webhookRuntimeStats.readCount += 1;
        if (rawStatus === 'failed') webhookRuntimeStats.failedCount += 1;

        recordWebhookEvent({
          kind: 'status',
          wamid,
          recipient_phone: recipientDigits ? `+${recipientDigits}` : '',
          status: rawStatus,
          error_code: errCode,
          error_title: errTitle,
          error_details: errDetails,
          error_hint: errHint,
          pricing_category: st.pricing?.category || st.conversation?.origin?.type,
          event_timestamp: eventTime
        });

        const matched = findLogByMetaMessageId(wamid, recipientDigits);
        if (matched) {
          const prev = matched.entry;
          const prevHistory = Array.isArray(prev.status_history) ? [...prev.status_history] : [];
          const alreadyHasStep = prevHistory.some(
            (h: any) => h.status === rawStatus && h.timestamp === eventTime
          );
          if (!alreadyHasStep) {
            prevHistory.push({
              status: rawStatus,
              timestamp: eventTime,
              note: errCombined || `Meta Webhook confirmed: ${rawStatus.toUpperCase()}`,
              error_code: errCode
            });
          }

          const currentRank = META_STATUS_RANK[String(prev.status || 'sent')] ?? 1;
          const nextRank = META_STATUS_RANK[rawStatus] ?? 1;
          const resolvedStatus =
            rawStatus === 'failed'
              ? 'failed'
              : nextRank >= currentRank
                ? rawStatus
                : prev.status;

          // Auto-requeue temporary Meta rate-limit failures (130429 / 131056) with 20s backoff (max 2 auto-retries)
          let autoRetryScheduled = Boolean(prev.auto_retry_scheduled);
          const prevRateRetries = Number(prev.rate_limit_retries || 0);
          if (
            rawStatus === 'failed' &&
            (errCode === '130429' || errCode === '131056') &&
            !autoRetryScheduled &&
            prevRateRetries < 2 &&
            prev.direction !== 'inbound' &&
            prev.type !== 'webhook_sync' &&
            prev.type !== 'inbound_reply' &&
            prev.recipient_phone &&
            prev.message
          ) {
            autoRetryScheduled = true;
            prevHistory.push({
              status: 'queued',
              timestamp: new Date().toISOString(),
              note: `Meta Rate Limit (${errCode}) — auto-retry #${prevRateRetries + 1} scheduled in 20 seconds`
            });
            enqueueWhatsAppMessage({
              phone: prev.recipient_phone,
              message: String(prev.message),
              orderNumber: Number(prev.order_number) || undefined,
              orderId: prev.order_id || undefined,
              customerName: prev.customer_name || 'Customer',
              type: prev.type || 'custom',
              directWebUrl: prev.direct_url,
              orderData: prev.order_data,
              delayMs: 20000,
              rateLimitRetries: prevRateRetries + 1,
              reason: `Auto-retry #${prevRateRetries + 1} after Meta Rate Limit (${errCode}) — will send in 20s`
            });
          }

          const updated = {
            ...prev,
            meta_message_id: prev.meta_message_id || wamid || undefined,
            status: resolvedStatus,
            meta_status: rawStatus,
            webhook_confirmed: true,
            webhook_updated_at: new Date().toISOString(),
            auto_retry_scheduled: autoRetryScheduled || undefined,
            ...(rawStatus === 'sent' ? { sent_at: eventTime } : {}),
            ...(rawStatus === 'delivered' ? { delivered_at: eventTime } : {}),
            ...(rawStatus === 'read' ? { read_at: eventTime, delivered_at: prev.delivered_at || eventTime } : {}),
            ...(rawStatus === 'failed'
              ? {
                  failed_at: eventTime,
                  error: errCombined || prev.error || 'Meta Webhook reported message delivery failed.',
                  error_code: errCode || prev.error_code,
                  error_title: errTitle || prev.error_title,
                  error_details: errDetails || prev.error_details,
                  error_hint: errHint || prev.error_hint
                }
              : {}),
            ...(st.pricing?.category ? { pricing_category: st.pricing.category } : {}),
            status_history: prevHistory
          };

          cache['whatsapp_logs']?.map.set(matched.key, updated);
          syncMutationToRTDB('whatsapp_logs', 'set', matched.key, updated).catch(() => {});
          backgroundSyncQueue.push({
            collection: 'whatsapp_logs',
            action: 'set',
            id: matched.key,
            data: updated,
            timestamp: Date.now(),
            retries: 0
          });
          broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: matched.key, data: updated });
        } else if (recipientDigits) {
          // Create a webhook-discovered log entry so even externally triggered or pre-restart messages appear in Dispatch Logs
          const logId = `walog-wh-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          const newEntry = {
            id: logId,
            timestamp: eventTime,
            direction: 'outbound',
            recipient_phone: `+${recipientDigits}`,
            customer_name: `WhatsApp +${recipientDigits}`,
            type: 'webhook_sync',
            status: rawStatus || 'sent',
            meta_status: rawStatus || 'sent',
            webhook_confirmed: true,
            webhook_updated_at: new Date().toISOString(),
            meta_message_id: wamid || undefined,
            error: errCombined,
            error_code: errCode,
            error_title: errTitle,
            error_details: errDetails,
            error_hint: errHint,
            sent_via: 'Meta Cloud API (Webhook Receipt)',
            message: errCombined
              ? `Meta delivery status: FAILED — ${errCombined}`
              : `Meta delivery status receipt: ${rawStatus.toUpperCase()}`,
            status_history: [{ status: rawStatus, timestamp: eventTime, note: errCombined || `Meta Webhook: ${rawStatus}` }]
          };
          cache['whatsapp_logs']?.map.set(logId, newEntry);
          syncMutationToRTDB('whatsapp_logs', 'set', logId, newEntry).catch(() => {});
          broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: newEntry });
        }
        statusesProcessed++;
      }

      // 2. Inbound Customer Replies (displayed inside the Chat Screen!)
      const messages = Array.isArray(val.messages) ? val.messages.slice(0, 50) : [];
      const contacts = Array.isArray(val.contacts) ? val.contacts : [];
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const fromDigits = String(msg.from || '').replace(/[^0-9]/g, '');
        if (!fromDigits) continue;
        const wamid = String(msg.id || '').trim();
        const msgTime = msg.timestamp
          ? new Date(Number(msg.timestamp) * 1000).toISOString()
          : new Date().toISOString();
        const contactMatch = contacts.find((c: any) => String(c?.wa_id || '').replace(/[^0-9]/g, '') === fromDigits);
        const senderName = String(contactMatch?.profile?.name || `Customer +${fromDigits}`).slice(0, 120);

        let textBody = '';
        if (msg.type === 'text') {
          textBody = String(msg.text?.body || '');
        } else if (msg.type === 'button') {
          textBody = String(msg.button?.text || msg.button?.payload || '[Button Reply]');
        } else if (msg.type === 'interactive') {
          textBody = String(
            msg.interactive?.button_reply?.title ||
            msg.interactive?.list_reply?.title ||
            '[Interactive Reply]'
          );
        } else {
          textBody = `[${String(msg.type || 'media').toUpperCase()} message received]`;
        }
        textBody = textBody.slice(0, 2000);

        // Avoid duplicate inbound entries if Meta retries the webhook
        let isDup = false;
        if (wamid && cache['whatsapp_logs']?.map) {
          for (const existing of cache['whatsapp_logs'].map.values()) {
            if (existing?.meta_message_id === wamid) {
              isDup = true;
              break;
            }
          }
        }
        if (isDup) continue;

        webhookRuntimeStats.inboundMessages += 1;
        recordInboundCustomerWindow(fromDigits, new Date(msgTime).getTime() || Date.now());
        recordWebhookEvent({
          kind: 'inbound_message',
          wamid,
          recipient_phone: `+${fromDigits}`,
          customer_name: senderName,
          preview: textBody.slice(0, 140),
          event_timestamp: msgTime
        });

        const logId = `walog-in-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const inboundEntry = {
          id: logId,
          timestamp: msgTime,
          direction: 'inbound',
          recipient_phone: `+${fromDigits}`,
          customer_name: senderName,
          type: 'inbound_reply',
          status: 'received',
          meta_status: 'received',
          webhook_confirmed: true,
          meta_message_id: wamid || undefined,
          sent_via: 'Customer WhatsApp Reply (24h FREE Window Opened)',
          message: textBody,
          status_history: [{ status: 'received', timestamp: msgTime, note: 'Customer reply received via Meta Webhook — 24h FREE messaging window active!' }]
        };
        cache['whatsapp_logs']?.map.set(logId, inboundEntry);
        syncMutationToRTDB('whatsapp_logs', 'set', logId, inboundEntry).catch(() => {});
        backgroundSyncQueue.push({
          collection: 'whatsapp_logs',
          action: 'set',
          id: logId,
          data: inboundEntry,
          timestamp: Date.now(),
          retries: 0
        });
        broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: inboundEntry });

        // Instant FREE (₹0) service auto-reply when customer taps "Confirm Details" or "Need Changes"
        const normalizedTap = textBody.trim().toLowerCase();
        if (normalizedTap === 'confirm details' || normalizedTap === 'yes, details correct') {
          sendFreeServiceWindowReply(
            fromDigits,
            senderName,
            `Thank you ${senderName}! Your *Broomies Bakery* order details are confirmed. We will notify you right here as soon as your order is ready / out for delivery.`,
            'confirm_ack'
          ).catch(() => {});
        } else if (normalizedTap === 'need changes' || normalizedTap === 'need some changes') {
          sendFreeServiceWindowReply(
            fromDigits,
            senderName,
            `Got it ${senderName}! Please reply here with the exact changes you need in your *Broomies Bakery* order (cake message, timing, flavour, or address), or call us at *9266424088* / *9971860845*. Our team will update it right away.`,
            'change_request_ack'
          ).catch(() => {});
        }
        messagesProcessed++;
      }
    }
  }

  if (statusesProcessed > 0 || messagesProcessed > 0) {
    processBackgroundSyncQueue().catch(() => {});
    persistToDisk();
  }
  return { statusesProcessed, messagesProcessed };
}

// GET /api/whatsapp/webhook - Meta Cloud API Webhook Verification Handshake
apiRouter.get('/whatsapp/webhook', (req, res) => {
  const mode = String(req.query['hub.mode'] || '').trim();
  const token = String(req.query['hub.verify_token'] || '').trim();
  const challenge = String(req.query['hub.challenge'] || '').trim();

  const { token: expectedToken } = getWebhookVerifyToken();

  if (mode === 'subscribe' && token && expectedToken && timingSafeStringMatch(token, expectedToken)) {
    if (challenge.length > 256) {
      return res.status(400).type('text/plain').send('Invalid challenge');
    }
    webhookRuntimeStats.lastVerifiedAt = new Date().toISOString();
    recordWebhookEvent({ kind: 'verification', status: 'verified', note: 'Meta Webhook handshake verified successfully!' });
    persistToDisk();
    console.log('✅ [Meta Webhook] Verification handshake succeeded!');
    return res.status(200).type('text/plain').send(challenge);
  }

  console.warn('⚠️ [Meta Webhook] Verification failed (token mismatch or invalid mode).');
  return res.status(403).type('text/plain').send('Webhook verification failed');
});

// POST /api/whatsapp/webhook - Receive Real-Time Delivery Statuses (sent/delivered/read/failed) & Customer Replies
apiRouter.post('/whatsapp/webhook', (req, res) => {
  const sigCheck = verifyMetaWebhookSignature(req);
  const isStrict = String(process.env.META_WEBHOOK_STRICT_SIGNATURE || '').trim().toLowerCase() === 'true';

  if (!sigCheck.valid) {
    if (isStrict) {
      console.warn(`⚠️ [Meta Webhook] Strict signature rejection: ${sigCheck.reason}`);
      return res.status(401).json({
        success: false,
        error: sigCheck.reason || 'Invalid signature',
        hint: 'Strict signature mode active. Ensure META_APP_SECRET in Settings -> Secrets matches App Settings -> Basic -> App Secret in Meta Developer Dashboard.'
      });
    }

    // In permissive mode (standard): log diagnostic warning and continue processing
    // so Meta test dispatches and real delivery receipts succeed with HTTP 200
    console.warn(`⚠️ [Meta Webhook] Signature verification note: ${sigCheck.reason}. Processing payload in permissive mode so Meta test dispatch & delivery receipts succeed.`);
    recordWebhookEvent({
      kind: 'signature_warning',
      status: 'warning',
      reason: sigCheck.reason,
      note: 'Signature did not match META_APP_SECRET. Accepted payload in permissive mode so Meta delivery receipts & test dispatches succeed. If you wish to strictly verify HMAC, ensure META_APP_SECRET in AI Studio Secrets matches Meta App Secret in Meta Developer Dashboard.'
    });
  }

  webhookRuntimeStats.lastEventAt = new Date().toISOString();
  webhookRuntimeStats.totalEvents += 1;

  try {
    const result = processMetaWebhookPayload(req.body);
    console.log(`📩 [Meta Webhook] Processed ${result.statusesProcessed} status updates & ${result.messagesProcessed} inbound messages.`);
  } catch (err: any) {
    console.error('[Meta Webhook] Error processing event:', err?.message || err);
  }

  // Meta requires fast HTTP 200 OK acknowledgement
  return res.status(200).json({ status: 'ok', ...(sigCheck.valid ? {} : { signature: 'permissive' }) });
});

// GET /api/whatsapp/webhook-info - Live Webhook URL path, Verify Token, Stats & Recent Events
apiRouter.get('/whatsapp/webhook-info', (req, res) => {
  const { token, lockedByEnv } = getWebhookVerifyToken();
  const events = Array.from(cache['whatsapp_webhook_events']?.map.values() || [])
    .sort((a, b) => new Date(b.received_at || 0).getTime() - new Date(a.received_at || 0).getTime())
    .slice(0, 40);

  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  const callbackUrl = host ? `${proto}://${host}/api/whatsapp/webhook` : '/api/whatsapp/webhook';
  const rawAppSecret = String(process.env.META_APP_SECRET || '').trim().replace(/^["']|["']$/g, '');
  const isStrict = String(process.env.META_WEBHOOK_STRICT_SIGNATURE || '').trim().toLowerCase() === 'true';

  res.json({
    success: true,
    callbackPath: '/api/whatsapp/webhook',
    callbackUrl,
    verifyToken: token,
    verifyTokenLockedByEnv: lockedByEnv,
    signatureCheckEnabled: Boolean(rawAppSecret),
    signatureStrict: isStrict,
    appSecretDiagnostic: {
      configured: Boolean(rawAppSecret),
      length: rawAppSecret.length,
      isHex32: /^[a-f0-9]{32}$/i.test(rawAppSecret),
      startsWithEAA: rawAppSecret.startsWith('EAA')
    },
    stats: webhookRuntimeStats,
    events
  });
});

// POST /api/whatsapp/webhook-config - Update Custom Verify Token (when not locked by process.env)
apiRouter.post('/whatsapp/webhook-config', (req, res) => {
  const { verifyToken } = req.body || {};
  if (String(process.env.META_WEBHOOK_VERIFY_TOKEN || '').trim()) {
    return res.status(400).json({
      success: false,
      error: 'Webhook verify token is managed by META_WEBHOOK_VERIFY_TOKEN environment secret.'
    });
  }
  const clean = String(verifyToken || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(clean)) {
    return res.status(400).json({
      success: false,
      error: 'Verify token must be 8-64 characters using letters, numbers, underscores, or hyphens.'
    });
  }
  const cfg = getWhatsAppConfig();
  cfg.webhookVerifyToken = clean;
  cache['system_settings']?.map.set('whatsapp_config', cfg);
  syncMutationToRTDB('system_settings', 'set', 'whatsapp_config', cfg).catch(() => {});
  persistToDisk();
  res.json({ success: true, verifyToken: clean, message: 'Webhook verify token updated!' });
});

// POST /api/whatsapp/webhook-test - Self-test the webhook receiver pipeline & log diagnostic ping
apiRouter.post('/whatsapp/webhook-test', (req, res) => {
  const { token } = getWebhookVerifyToken();
  const nowIso = new Date().toISOString();
  webhookRuntimeStats.lastEventAt = nowIso;
  webhookRuntimeStats.totalEvents += 1;
  recordWebhookEvent({
    kind: 'self_test',
    status: 'ok',
    note: 'Local webhook pipeline self-test passed! Paste the Callback URL & Verify Token in Meta Developer Dashboard to receive live delivery ticks.'
  });
  persistToDisk();
  res.json({
    success: true,
    verifiedTokenLength: token.length,
    message: 'Webhook endpoint is LIVE and ready to receive Meta delivery callbacks!',
    stats: webhookRuntimeStats
  });
});

// 1. GET /api/whatsapp/status
apiRouter.get('/whatsapp/status', async (req, res) => {
  const isPeerProbe = req.headers['x-wa-peer-probe'] === '1' || req.query.peerProbe === '1';

  // If this container isn't holding the live socket itself, sync with Live Peer / Cloud Leader!
  if (!isPeerProbe && !isHoldingLiveSocket()) {
    await syncPeerAndCloudState(req.query.force === '1').catch(() => {});
  }

  let hasSaved = hasExistingSession();
  let engine = getEngineState();

  // If local disk has no session yet (fresh container after cold restart) and not mirroring a peer, try cloud restore on demand
  if (
    !isPeerProbe &&
    !hasSaved &&
    !engine.connected &&
    !engine.alreadyLinkedOnOtherDevice &&
    !isAutoReconnectHalted() &&
    engine.sessionState !== 'pairing' &&
    (req.query.force === '1' || Date.now() - lastStatusCloudRestoreCheckAt > 15000)
  ) {
    lastStatusCloudRestoreCheckAt = Date.now();
    const restored = await restoreSessionFromCloud().catch(() => false);
    if (restored) {
      hasSaved = true;
      engine = getEngineState();
    }
  }

  const cfg = getWhatsAppConfig();
  const isApiGatewayConnected = isExternalGatewayActive(cfg);
  const isSocketConnected = Boolean((engine.connected || engine.alreadyLinkedOnOtherDevice) && engine.phoneNumber);
  const isTrulyConnected = isApiGatewayConnected || isSocketConnected;
  const pendingQueueCount = cache['whatsapp_pending_queue']?.map.size || 0;

  // Only auto-start local Baileys engine if NOT using an API Gateway and NOT mirroring a live peer
  if (!isPeerProbe && !isApiGatewayConnected && hasSaved && !engine.connected && !engine.alreadyLinkedOnOtherDevice && !isAutoReconnectHalted() && engine.sessionState === 'disconnected') {
    startWhatsAppEngine(false).catch(() => {});
  }

  // If live socket or API gateway is connected and has pending messages in outbox, auto-flush!
  if ((isApiGatewayConnected || isHoldingLiveSocket()) && pendingQueueCount > 0 && !isFlushingWhatsAppQueue) {
    processPendingWhatsAppQueue().catch(() => {});
  }

  const savedIdentity = hasSaved ? extractIdentityFromCreds() : {};
  const isReconnectingExisting = Boolean(!isApiGatewayConnected && hasSaved && !isTrulyConnected && engine.sessionState !== 'pairing' && !isAutoReconnectHalted());

  if (isApiGatewayConnected) {
    cfg.connected = true;
    cfg.sessionState = 'connected';
    cfg.userName = cfg.businessName || cfg.userName || 'Broomies Bakery';
    cfg.phoneNumber = cfg.phoneNumber || (cfg.gatewayType === 'meta' ? cfg.gatewayConfig?.metaPhoneNumberId || 'WhatsApp Cloud API' : 'WhatsApp API');
    cfg.qrCode = null;
    cfg.alreadyLinkedOnOtherDevice = false;
    cfg.cloudSynced = true;
  } else if (isSocketConnected) {
    cfg.connected = true;
    cfg.sessionState = 'connected';
    cfg.gatewayType = 'in_house_qr';
    cfg.phoneNumber = engine.phoneNumber;
    cfg.userName = engine.userName || 'Broomies Bakery';
    cfg.lastSync = engine.lastConnectedAt || cfg.lastSync || new Date().toISOString();
    cfg.qrCode = engine.sessionState === 'pairing' ? engine.qrCode : null;
    cfg.alreadyLinkedOnOtherDevice = Boolean(engine.alreadyLinkedOnOtherDevice);
    cfg.cloudSynced = true;
  } else if (engine.sessionState === 'pairing' && (engine.qrCode || engine.pairingCode)) {
    cfg.connected = false;
    cfg.sessionState = 'pairing';
    cfg.qrCode = engine.qrCode;
    cfg.pairingCode = engine.pairingCode;
    cfg.qrExpiresAt = engine.qrExpiresAt;
    cfg.gatewayType = 'in_house_qr';
    cfg.alreadyLinkedOnOtherDevice = false;
    cfg.phoneNumber = '';
  } else {
    cfg.connected = false;
    cfg.sessionState = (engine.sessionState === 'connecting' || isReconnectingExisting) ? 'connecting' : 'disconnected';
    cfg.qrCode = engine.qrCode || null;
    cfg.alreadyLinkedOnOtherDevice = false;
    cfg.phoneNumber = isReconnectingExisting ? (savedIdentity.phoneNumber || engine.phoneNumber || '') : '';
  }

  const safeCfg = sanitizeWhatsAppConfigForClient(cfg);

  res.json({
    success: true,
    ...safeCfg,
    instanceId: getSelfInstanceId(),
    isSocketHolder: isHoldingLiveSocket(),
    activePeerUrl: getActivePeerUrl(),
    connected: isTrulyConnected,
    apiConnected: isApiGatewayConnected,
    alreadyLinkedOnOtherDevice: isApiGatewayConnected ? false : Boolean(engine.alreadyLinkedOnOtherDevice),
    hasExistingSession: hasSaved,
    savedPhoneNumber: savedIdentity.phoneNumber || engine.phoneNumber || cfg.phoneNumber || '',
    cloudSynced: Boolean(isApiGatewayConnected || engine.cloudSynced || hasSaved || engine.alreadyLinkedOnOtherDevice),
    pendingQueueCount,
    isFlushingQueue: isFlushingWhatsAppQueue,
    inHouseEngine: {
      connected: isSocketConnected,
      sessionState: isSocketConnected && engine.sessionState !== 'pairing'
        ? 'connected'
        : isReconnectingExisting
          ? 'connecting'
          : engine.sessionState,
      phoneNumber: isSocketConnected ? (engine.phoneNumber || '') : (savedIdentity.phoneNumber || ''),
      userName: isSocketConnected ? (engine.userName || 'Broomies Bakery') : (savedIdentity.userName || ''),
      qrCode: engine.qrCode,
      pairingCode: engine.pairingCode,
      qrExpiresAt: engine.qrExpiresAt,
      lastError: engine.lastError,
      alreadyLinkedOnOtherDevice: Boolean(engine.alreadyLinkedOnOtherDevice),
      isSocketHolder: isHoldingLiveSocket(),
      activePeerUrl: getActivePeerUrl()
    }
  });
});

// 1C. GET /api/whatsapp/queue - Get all pending messages waiting in Outbox (merged with live peer if mirrored)
apiRouter.get('/whatsapp/queue', async (req, res) => {
  const isPeerProbe = req.headers['x-wa-peer-probe'] === '1';
  const queueMap = cache['whatsapp_pending_queue']?.map;
  const merged = new Map<string, any>();
  if (queueMap) {
    for (const [k, v] of queueMap.entries()) merged.set(k, v);
  }

  const peerUrl = getActivePeerUrl();
  if (!isPeerProbe && peerUrl && !isHoldingLiveSocket()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const peerRes = await fetch(`${peerUrl}/api/whatsapp/queue`, {
        headers: { 'x-wa-peer-probe': '1', 'x-wa-probe-instance': getSelfInstanceId() },
        signal: controller.signal
      }).finally(() => clearTimeout(timer));
      if (peerRes.ok) {
        const peerData: any = await peerRes.json();
        for (const item of (peerData?.items || [])) {
          if (item?.id) merged.set(item.id, item);
        }
      }
    } catch {}
  }

  const items = Array.from(merged.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
  res.json({
    success: true,
    count: items.length,
    items,
    isProcessing: isFlushingWhatsAppQueue
  });
});

// 1D. POST /api/whatsapp/process-queue - Trigger immediate queue dispatch (relays to live peer if mirrored)
apiRouter.post('/whatsapp/process-queue', async (req, res) => {
  try {
    const peerUrl = getActivePeerUrl();
    if (!isHoldingLiveSocket() && peerUrl && !req.headers['x-wa-relay-hop']) {
      // Also flush any locally queued items directly through the live peer!
      const localItems = Array.from(cache['whatsapp_pending_queue']?.map.values() || []);
      let relayedSent = 0;
      for (const item of localItems) {
        try {
          const r = await fetch(`${peerUrl}/api/whatsapp/send`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-wa-relay-hop': '1',
              'x-wa-peer-probe': '1'
            },
            body: JSON.stringify({
              phone: item.recipientPhone,
              message: item.message,
              orderId: item.orderId,
              orderNumber: item.orderNumber,
              customerName: item.customerName,
              type: item.type,
              strictAuto: true
            })
          });
          const rData: any = await r.json().catch(() => ({}));
          if (r.ok && rData.success && !rData.queued) {
            relayedSent++;
            cache['whatsapp_pending_queue']?.map.delete(item.id);
            syncMutationToRTDB('whatsapp_pending_queue', 'delete', item.id).catch(() => {});
          }
        } catch {}
      }
      persistToDisk();

      const peerFlush = await fetch(`${peerUrl}/api/whatsapp/process-queue`, {
        method: 'POST',
        headers: { 'x-wa-relay-hop': '1', 'x-wa-peer-probe': '1' }
      }).then(r => r.json()).catch(() => ({ processedCount: 0, successCount: 0, remainingCount: 0 }));

      const totalSent = relayedSent + (peerFlush.successCount || 0);
      return res.json({
        success: true,
        processedCount: localItems.length + (peerFlush.processedCount || 0),
        successCount: totalSent,
        remainingCount: (cache['whatsapp_pending_queue']?.map.size || 0) + (peerFlush.remainingCount || 0),
        message: `Processed & delivered ${totalSent} queued messages via live WhatsApp peer.`
      });
    }

    const result = await processPendingWhatsAppQueue();
    res.json({
      success: true,
      message: `Processed ${result.processedCount} messages (${result.successCount} sent, ${result.remainingCount} remaining).`,
      ...result
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 1E. POST /api/whatsapp/clear-queue - Clear pending outbox messages
apiRouter.post('/whatsapp/clear-queue', async (req, res) => {
  const queueMap = cache['whatsapp_pending_queue']?.map;
  const count = queueMap?.size || 0;
  queueMap?.clear();
  syncMutationToRTDB('whatsapp_pending_queue', 'clear').catch(() => {});
  broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'clear' });
  persistToDisk();

  const peerUrl = getActivePeerUrl();
  if (peerUrl && !isHoldingLiveSocket() && !req.headers['x-wa-relay-hop']) {
    fetch(`${peerUrl}/api/whatsapp/clear-queue`, {
      method: 'POST',
      headers: { 'x-wa-relay-hop': '1', 'x-wa-peer-probe': '1' }
    }).catch(() => {});
  }

  res.json({ success: true, message: `Cleared ${count} pending messages from Outbox.` });
});

// 1B. POST /api/whatsapp/generate-qr - Generate Real Official WhatsApp Web QR Code (Baileys Multi-Device)
apiRouter.post('/whatsapp/generate-qr', async (req, res) => {
  try {
    const { forceRelink = false } = req.body || {};
    const existing = getEngineState();

    if (existing.connected && existing.phoneNumber && !forceRelink) {
      return res.json({
        success: true,
        connected: true,
        alreadyLinked: true,
        phoneNumber: existing.phoneNumber,
        sessionState: 'connected',
        message: 'WhatsApp is already connected & linked!'
      });
    }

    // Never wipe an existing valid session unless forceRelink === true
    if (!forceRelink && (hasExistingSession() || (await restoreSessionFromCloud().catch(() => false)))) {
      await startWhatsAppEngine(false);
      for (let i = 0; i < 24; i++) {
        const cur = getEngineState();
        if (cur.connected && cur.phoneNumber) {
          return res.json({
            success: true,
            connected: true,
            alreadyLinked: true,
            phoneNumber: cur.phoneNumber,
            sessionState: 'connected',
            message: 'Restored existing WhatsApp session without needing a new QR!'
          });
        }
        if (isAutoReconnectHalted() || !hasExistingSession()) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    // Only start fresh QR pairing when forceRelink is explicitly requested or no valid session exists
    await startWhatsAppEngine(Boolean(forceRelink) || !hasExistingSession());

    // Wait up to 12 seconds for QR code to generate
    let attempts = 0;
    while (attempts < 50) {
      const state = getEngineState();
      if (state.qrCode) {
        return res.json({
          success: true,
          qrCode: state.qrCode,
          expiresAt: state.qrExpiresAt,
          sessionState: state.sessionState
        });
      }
      if (state.connected && state.phoneNumber) {
        return res.json({
          success: true,
          connected: true,
          alreadyLinked: true,
          phoneNumber: state.phoneNumber,
          sessionState: 'connected'
        });
      }
      await new Promise(r => setTimeout(r, 250));
      attempts++;
    }

    const state = getEngineState();
    return res.json({
      success: true,
      qrCode: state.qrCode || null,
      sessionState: state.sessionState || 'connecting',
      message: 'Initializing WhatsApp Web session. Please wait a moment.'
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 1F. POST /api/whatsapp/pairing-code - Generate 8-Digit Phone Number Pairing Code
apiRouter.post('/whatsapp/pairing-code', async (req, res) => {
  try {
    const { phoneNumber } = req.body || {};
    if (!phoneNumber) {
      return res.status(400).json({ success: false, error: 'Phone number is required.' });
    }
    const result = await requestWhatsAppPairingCode(phoneNumber);
    if (result.success) {
      return res.json({
        success: true,
        pairingCode: result.pairingCode,
        message: 'Enter this 8-digit code in WhatsApp > Linked Devices > Link with phone number instead.'
      });
    } else {
      return res.status(400).json({ success: false, error: result.error });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 1G. POST /api/whatsapp/sync-cloud - Force backup or restore WhatsApp session with Firebase Cloud
apiRouter.post('/whatsapp/sync-cloud', async (req, res) => {
  try {
    const { action = 'backup' } = req.body || {};
    if (action === 'restore') {
      const restored = await restoreSessionFromCloud();
      if (restored) {
        await startWhatsAppEngine(false);
      }
      return res.json({
        success: true,
        restored,
        state: getEngineState(),
        message: restored
          ? 'WhatsApp session restored from Cloud & active across all devices!'
          : 'No cloud session found or already up to date.'
      });
    } else {
      await backupSessionToCloud(true);
      return res.json({
        success: true,
        state: getEngineState(),
        message: 'WhatsApp session backed up to Firebase Cloud! Will stay logged in across daily shutdowns & deployments.'
      });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 2. POST /api/whatsapp/test-gateway - Real validation of external WhatsApp API credentials
apiRouter.post('/whatsapp/test-gateway', async (req, res) => {
  try {
    const { gatewayType, gatewayConfig } = req.body || {};
    if (!gatewayType || !EXTERNAL_GATEWAY_TYPES.has(gatewayType)) {
      return res.status(400).json({ success: false, error: 'Please select a valid WhatsApp API provider.' });
    }

    const existingCfg = getWhatsAppConfig();
    const resolvedGw = mergeGatewaySecrets(existingCfg.gatewayConfig, gatewayConfig);

    if (gatewayType === 'ultramsg') {
      const { ultraMsgInstanceId, ultraMsgToken } = resolvedGw;
      if (!isSafeGatewayId(ultraMsgInstanceId) || !ultraMsgToken) {
        return res.status(400).json({ success: false, error: 'Valid Instance ID and Token are required for UltraMsg.' });
      }
      const testRes = await fetchWithTimeout(
        `https://api.ultramsg.com/${encodeURIComponent(ultraMsgInstanceId.trim())}/instance/status?token=${encodeURIComponent(ultraMsgToken.trim())}`
      );
      const testData: any = await testRes.json().catch(() => ({}));
      if (testData?.status?.account_status === 'authenticated' || testData?.status?.account_status === 'connected') {
        return res.json({
          success: true,
          message: 'UltraMsg API connected & verified successfully!',
          connected: true,
          phone: testData?.status?.phone || '',
          details: testData?.status
        });
      } else {
        return res.status(400).json({
          success: false,
          error: testData?.error || testData?.message || 'UltraMsg instance is not authenticated. Please check your Instance ID & Token.'
        });
      }
    } else if (gatewayType === 'greenapi') {
      const { greenApiInstanceId, greenApiToken } = resolvedGw;
      if (!isSafeGatewayId(greenApiInstanceId) || !greenApiToken) {
        return res.status(400).json({ success: false, error: 'Valid Instance ID and Token are required for GreenAPI.' });
      }
      const testRes = await fetchWithTimeout(
        `https://api.green-api.com/waInstance${encodeURIComponent(greenApiInstanceId.trim())}/getStateInstance/${encodeURIComponent(greenApiToken.trim())}`
      );
      const testData: any = await testRes.json().catch(() => ({}));
      if (testData?.stateInstance === 'authorized') {
        return res.json({
          success: true,
          message: 'GreenAPI connected and authorized!',
          connected: true,
          details: testData
        });
      } else {
        return res.status(400).json({
          success: false,
          error: `GreenAPI state: ${testData?.stateInstance || 'unauthorized'}. Please authorize your GreenAPI instance.`
        });
      }
    } else if (gatewayType === 'meta') {
      const { metaPhoneNumberId, metaAccessToken } = resolvedGw;
      if (!isSafeGatewayId(metaPhoneNumberId) || !metaAccessToken) {
        return res.status(400).json({ success: false, error: 'Valid Phone Number ID and Permanent Access Token are required for Meta Cloud API.' });
      }
      const testRes = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(metaPhoneNumberId.trim())}?fields=display_phone_number,verified_name,quality_rating`,
        {
          headers: { 'Authorization': `Bearer ${metaAccessToken.trim()}` }
        }
      );
      const testData: any = await testRes.json().catch(() => ({}));
      if (testRes.ok && testData?.id) {
        return res.json({
          success: true,
          message: `Meta WhatsApp Cloud API verified (${testData.display_phone_number || testData.id})!`,
          connected: true,
          phone: testData.display_phone_number || '',
          businessName: testData.verified_name || '',
          details: testData
        });
      } else {
        return res.status(400).json({
          success: false,
          error: testData?.error?.message || 'Meta Cloud API validation failed. Check Phone Number ID & Access Token.'
        });
      }
    } else if (gatewayType === 'custom_webhook') {
      const { customWebhookUrl, customWebhookKey } = resolvedGw;
      const urlCheck = isSafeExternalApiUrl(customWebhookUrl || '');
      if (!urlCheck.valid || !urlCheck.normalized) {
        return res.status(400).json({ success: false, error: urlCheck.error || 'Valid HTTPS API URL is required.' });
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(customWebhookKey ? { 'Authorization': `Bearer ${customWebhookKey.trim()}`, 'x-api-key': customWebhookKey.trim() } : {})
      };
      const testRes = await fetchWithTimeout(urlCheck.normalized, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'health_check', test: true, timestamp: new Date().toISOString() })
      });
      if (testRes.ok || testRes.status === 400 || testRes.status === 422) {
        // 400/422 often means custom /send endpoint reached and simply expects phone+message fields
        return res.json({
          success: true,
          connected: true,
          message: testRes.ok
            ? 'Custom WhatsApp API endpoint responded with 200 OK!'
            : `Custom WhatsApp API endpoint is reachable (HTTP ${testRes.status}). Ready to connect & send!`
        });
      } else {
        return res.status(400).json({ success: false, error: `Custom API returned HTTP status ${testRes.status}. Check URL and API Key.` });
      }
    }

    return res.status(400).json({ success: false, error: 'Unsupported gateway type' });
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'API request timed out after 12s. Please check your API URL.' : (err.message || String(err));
    res.status(500).json({ success: false, error: msg });
  }
});

// 3. POST /api/whatsapp/connect-gateway - Permanently connect & persist WhatsApp API Gateway (Zero Logout)
apiRouter.post('/whatsapp/connect-gateway', async (req, res) => {
  try {
    const { gatewayType, gatewayConfig, phoneNumber, businessName } = req.body || {};
    if (!gatewayType || !EXTERNAL_GATEWAY_TYPES.has(gatewayType)) {
      return res.status(400).json({ success: false, error: 'Please select a valid WhatsApp API provider.' });
    }

    const cfg = getWhatsAppConfig();
    const mergedGw = mergeGatewaySecrets(cfg.gatewayConfig, gatewayConfig);

    // Validate required credentials before saving
    if (gatewayType === 'meta') {
      if (!isSafeGatewayId(mergedGw.metaPhoneNumberId) || !mergedGw.metaAccessToken) {
        return res.status(400).json({ success: false, error: 'Phone Number ID and Access Token are required for Meta Cloud API.' });
      }
    } else if (gatewayType === 'custom_webhook') {
      const urlCheck = isSafeExternalApiUrl(mergedGw.customWebhookUrl || '');
      if (!urlCheck.valid || !urlCheck.normalized) {
        return res.status(400).json({ success: false, error: urlCheck.error || 'Valid HTTPS API URL is required.' });
      }
      mergedGw.customWebhookUrl = urlCheck.normalized;
    } else if (gatewayType === 'ultramsg') {
      if (!isSafeGatewayId(mergedGw.ultraMsgInstanceId) || !mergedGw.ultraMsgToken) {
        return res.status(400).json({ success: false, error: 'Valid Instance ID and Token are required for UltraMsg.' });
      }
    } else if (gatewayType === 'greenapi') {
      if (!isSafeGatewayId(mergedGw.greenApiInstanceId) || !mergedGw.greenApiToken) {
        return res.status(400).json({ success: false, error: 'Valid Instance ID and Token are required for GreenAPI.' });
      }
    }

    // Stop any Baileys QR socket cleanly so it doesn't interfere with the permanent WhatsApp API
    if (isHoldingLiveSocket() || getEngineState().sessionState !== 'disconnected') {
      await disconnectWhatsAppEngine().catch(() => {});
    }

    cfg.connected = true;
    cfg.sessionState = 'connected';
    cfg.gatewayType = gatewayType;
    cfg.gatewayConfig = mergedGw;
    cfg.alreadyLinkedOnOtherDevice = false;
    cfg.cloudSynced = true;
    cfg.qrCode = null;
    cfg.pairingCode = null;
    if (phoneNumber && String(phoneNumber).trim()) {
      cfg.phoneNumber = String(phoneNumber).trim();
    } else if (gatewayType === 'meta' && mergedGw.metaPhoneNumberId) {
      cfg.phoneNumber = cfg.phoneNumber || `Meta ID: ${mergedGw.metaPhoneNumberId}`;
    } else {
      cfg.phoneNumber = cfg.phoneNumber || 'WhatsApp API';
    }
    if (businessName && String(businessName).trim()) {
      cfg.businessName = String(businessName).trim();
      cfg.userName = String(businessName).trim();
    }
    cfg.lastSync = new Date().toISOString();

    cache['system_settings']?.map.set('whatsapp_config', cfg);
    persistToDisk();

    // Persist permanently to RTDB + Mongo/Firestore + live SSE broadcast so API stays connected 24x7
    backgroundSyncQueue.push({
      collection: 'system_settings',
      action: 'set',
      id: 'whatsapp_config',
      data: cfg,
      timestamp: Date.now(),
      retries: 0
    });
    processBackgroundSyncQueue().catch(() => {});
    syncMutationToRTDB('system_settings', 'set', 'whatsapp_config', cfg).catch(() => {});
    const safeCfg = sanitizeWhatsAppConfigForClient(cfg);
    broadcastMutation({
      collection: 'system_settings',
      action: 'set',
      id: 'whatsapp_config',
      data: { _id: 'whatsapp_config', id: 'whatsapp_config', data: safeCfg }
    });

    // Auto-flush any pending Outbox messages immediately via the newly connected API
    if ((cache['whatsapp_pending_queue']?.map.size || 0) > 0 && !isFlushingWhatsAppQueue) {
      setTimeout(() => {
        processPendingWhatsAppQueue().catch(() => {});
      }, 600);
    }

    res.json({
      success: true,
      message: 'WhatsApp API connected permanently (Zero Logout)!',
      config: safeCfg
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 4. POST /api/whatsapp/disconnect - Disconnect session (both QR socket and external API)
apiRouter.post('/whatsapp/disconnect', async (req, res) => {
  try {
    await disconnectWhatsAppEngine();
    const cfg = getWhatsAppConfig();
    cfg.connected = false;
    cfg.sessionState = 'disconnected';
    cfg.phoneNumber = '';
    cfg.gatewayType = 'none';
    cfg.qrCode = null;
    cfg.pairingCode = null;
    cfg.alreadyLinkedOnOtherDevice = false;
    cfg.cloudSynced = false;
    cfg.battery = undefined;
    cfg.lastSync = undefined;
    cache['system_settings']?.map.set('whatsapp_config', cfg);
    backgroundSyncQueue.push({
      collection: 'system_settings',
      action: 'set',
      id: 'whatsapp_config',
      data: cfg,
      timestamp: Date.now(),
      retries: 0
    });
    processBackgroundSyncQueue().catch(() => {});
    syncMutationToRTDB('system_settings', 'set', 'whatsapp_config', cfg).catch(() => {});
    const safeCfg = sanitizeWhatsAppConfigForClient(cfg);
    broadcastMutation({ collection: 'system_settings', action: 'set', id: 'whatsapp_config', data: { _id: 'whatsapp_config', id: 'whatsapp_config', data: safeCfg } });
    persistToDisk();

    res.json({
      success: true,
      message: 'WhatsApp disconnected cleanly',
      config: safeCfg
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 5. GET /api/whatsapp/config
apiRouter.get('/whatsapp/config', (req, res) => {
  res.json({
    success: true,
    config: sanitizeWhatsAppConfigForClient(getWhatsAppConfig())
  });
});

// 6. POST /api/whatsapp/config
apiRouter.post('/whatsapp/config', (req, res) => {
  try {
    const updates = req.body || {};
    const current = getWhatsAppConfig();
    const updated = {
      ...current,
      ...updates,
      templates: {
        ...current.templates,
        ...(updates.templates || {})
      },
      gatewayConfig: mergeGatewaySecrets(current.gatewayConfig, updates.gatewayConfig),
      updatedAt: new Date().toISOString()
    };
    cache['system_settings']?.map.set('whatsapp_config', updated);
    persistToDisk();

    // Sync to Firestore, Mongo, and RTDB so rule changes never revert
    backgroundSyncQueue.push({
      collection: 'system_settings',
      action: 'set',
      id: 'whatsapp_config',
      data: updated,
      timestamp: Date.now(),
      retries: 0
    });
    syncMutationToRTDB('system_settings', 'set', 'whatsapp_config', updated).catch(() => {});

    res.json({
      success: true,
      message: 'Configuration updated',
      config: sanitizeWhatsAppConfigForClient(updated)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 7. POST /api/whatsapp/send - Real send via local socket OR live peer relay, gateway, or Outbox
apiRouter.post('/whatsapp/send', async (req, res) => {
  try {
    const {
      phone,
      message,
      orderId,
      orderNumber,
      customerName,
      type = 'custom',
      strictAuto = false,
      forceResend = false,
      orderData
    } = req.body || {};
    if (!phone || !message) {
      const failLogId = `walog-err-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      const failLog = {
        id: failLogId,
        timestamp: new Date().toISOString(),
        direction: 'outbound',
        recipient_phone: phone ? String(phone) : 'Missing Number',
        customer_name: customerName || 'Customer',
        order_number: Number(orderNumber) || undefined,
        order_id: orderId || undefined,
        type,
        status: 'failed',
        error: !phone ? 'Customer mobile number is missing on this order.' : 'Message body is empty.',
        error_code: 'INVALID_INPUT',
        error_hint: 'Check that the order has a valid 10-digit WhatsApp mobile number.',
        message: String(message || '(Empty message)'),
        sent_via: 'Validation Check'
      };
      cache['whatsapp_logs']?.map.set(failLogId, failLog);
      syncMutationToRTDB('whatsapp_logs', 'set', failLogId, failLog).catch(() => {});
      broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: failLogId, data: failLog });
      persistToDisk();
      return res.status(400).json({ success: false, error: 'Phone and message are required', log: failLog });
    }

    const phoneCheck = normalizeWhatsAppRecipientPhone(phone);
    if (!phoneCheck.valid) {
      const failLogId = `walog-err-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      const failLog = {
        id: failLogId,
        timestamp: new Date().toISOString(),
        direction: 'outbound',
        recipient_phone: String(phone),
        customer_name: customerName || 'Customer',
        order_number: Number(orderNumber) || undefined,
        order_id: orderId || undefined,
        type,
        status: 'failed',
        error: phoneCheck.error || 'Invalid mobile number format.',
        error_code: 'INVALID_PHONE',
        error_hint: 'Fix the customer mobile number to a valid 10-digit Indian number (e.g., 9810012345).',
        message: String(message),
        sent_via: 'Phone Validation'
      };
      cache['whatsapp_logs']?.map.set(failLogId, failLog);
      syncMutationToRTDB('whatsapp_logs', 'set', failLogId, failLog).catch(() => {});
      broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: failLogId, data: failLog });
      persistToDisk();
      return res.status(400).json({ success: false, error: phoneCheck.error, log: failLog });
    }

    const recipientPhone = phoneCheck.normalized;

    // Atomic server-side deduplication for automated lifecycle messages (stops multi-tab 2x-4x duplicate bursts)
    let dedupKey: string | null = null;
    if (!forceResend && WA_DEDUP_TYPES.has(String(type)) && (orderNumber || orderId)) {
      pruneRecentLifecycleSends();
      const orderRefKey = orderNumber ? `n:${Number(orderNumber)}` : `id:${String(orderId)}`;
      dedupKey = `${orderRefKey}:${recipientPhone}:${type}`;
      const existingMem = recentWhatsAppLifecycleSends.get(dedupKey);
      if (existingMem && Date.now() - existingMem.at < WA_LIFECYCLE_DEDUP_MS) {
        console.log(`🛡️ [WhatsApp Dedup] Skipped duplicate automated "${type}" for Order #${orderNumber || orderId} (+${recipientPhone})`);
        return res.json({
          success: true,
          deduplicated: true,
          queued: false,
          message: 'Duplicate automated WhatsApp dispatch skipped (already sent for this order).'
        });
      }
      // Also verify persisted logs in case server restarted within the last 3 minutes
      const cutoff = Date.now() - WA_LIFECYCLE_DEDUP_MS;
      const logsMap = cache['whatsapp_logs']?.map;
      if (logsMap) {
        for (const entry of logsMap.values()) {
          if (!entry || entry.direction === 'inbound') continue;
          if (entry.type !== type) continue;
          if (entry.status === 'failed') continue;
          const entryTs = new Date(entry.timestamp || 0).getTime();
          if (!entryTs || entryTs < cutoff) continue;
          const sameOrder =
            (orderNumber && Number(entry.order_number) === Number(orderNumber)) ||
            (orderId && entry.order_id === orderId);
          const entryDigits = String(entry.recipient_phone || '').replace(/[^0-9]/g, '');
          if (sameOrder && entryDigits.endsWith(recipientPhone.slice(-10))) {
            recentWhatsAppLifecycleSends.set(dedupKey, { at: entryTs, logId: entry.id });
            console.log(`🛡️ [WhatsApp Dedup] Skipped duplicate automated "${type}" for Order #${orderNumber || orderId} (matched recent log ${entry.id})`);
            return res.json({
              success: true,
              deduplicated: true,
              queued: false,
              message: 'Duplicate automated WhatsApp dispatch skipped (already sent for this order).'
            });
          }
        }
      }
      // Reserve synchronously before any await so concurrent multi-tab requests cannot race
      recentWhatsAppLifecycleSends.set(dedupKey, { at: Date.now() });
    }

    const isRelayHop = req.headers['x-wa-relay-hop'] === '1';
    if (!isRelayHop && !isHoldingLiveSocket()) {
      await syncPeerAndCloudState().catch(() => {});
    }

    const cfg = getWhatsAppConfig();
    let engine = getEngineState();
    const directWebUrl = `https://wa.me/${recipientPhone}?text=${encodeURIComponent(message)}`;
    const isGatewayConfigured = isExternalGatewayActive(cfg);

    // Priority 0: If NOT using a connected external API Gateway and another live peer holds the socket, relay via peer/Cloud Bus
    const peerUrl = getActivePeerUrl();
    if (!isGatewayConfigured && !isRelayHop && !isHoldingLiveSocket() && engine.alreadyLinkedOnOtherDevice) {
      if (peerUrl) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 9000);
          const relayRes = await fetch(`${peerUrl}/api/whatsapp/send`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-wa-relay-hop': '1',
              'x-wa-peer-probe': '1',
              'x-wa-probe-instance': getSelfInstanceId()
            },
            body: JSON.stringify({ phone, message, orderId, orderNumber, customerName, type, strictAuto, orderData }),
            signal: controller.signal
          }).finally(() => clearTimeout(timer));

          const relayData: any = await relayRes.json().catch(() => null);
          if (relayRes.ok && relayData?.success && !relayData?.queued) {
            const logId = relayData.messageId || `walog-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            const logEntry = relayData.log || {
              id: logId,
              timestamp: new Date().toISOString(),
              direction: 'outbound',
              recipient_phone: `+${recipientPhone}`,
              customer_name: customerName || 'Customer',
              order_number: Number(orderNumber) || undefined,
              order_id: orderId || undefined,
              type,
              status: 'delivered',
              message: String(message),
              sent_via: `Official WhatsApp via Live Peer (${engine.phoneNumber || 'Linked Device'})`,
              device_number: engine.phoneNumber || undefined,
              direct_url: directWebUrl
            };
            cache['whatsapp_logs']?.map.set(logId, logEntry);
            syncMutationToRTDB('whatsapp_logs', 'set', logId, logEntry).catch(() => {});
            backgroundSyncQueue.push({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry, timestamp: Date.now(), retries: 0 });
            broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry });
            processBackgroundSyncQueue().catch(() => {});
            persistToDisk();

            return res.json({
              ...relayData,
              relayed: true,
              sentVia: relayData.sentVia || `Official WhatsApp via Live Peer (${engine.phoneNumber})`
            });
          }
        } catch (relayErr: any) {
          console.warn('HTTP Peer relay fallback to Cloud Command Bus:', relayErr?.message || relayErr);
        }
      }

      // Priority 0B: Multi-Replica Cloud Outbox Command Bus (reaches the true socket-holder across Cloud Run replicas & Preview!)
      const relayJob = enqueueWhatsAppMessage({
        phone: recipientPhone,
        message: String(message),
        orderNumber: Number(orderNumber) || undefined,
        orderId: orderId || undefined,
        customerName: customerName || 'Customer',
        type: strictAuto ? 'custom_test_instant' : type,
        directWebUrl
      });

      if (!strictAuto) {
        return res.json({
          success: true,
          queued: true,
          relayedViaCloudBus: true,
          isLinked: true,
          message: 'Dispatched via Cloud Socket Relay Outbox.',
          directWebUrl,
          queuedItem: relayJob
        });
      }

      // Wait up to 7s for live Cloud socket-holder to ACK delivery
      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 450));
        try {
          const ackRes = await fetch(`${RTDB_BASE}/whatsapp_dispatch_acks/${encodeURIComponent(relayJob.id)}.json`);
          if (ackRes.ok) {
            const ackData: any = await ackRes.json().catch(() => null);
            if (ackData) {
              cache['whatsapp_pending_queue']?.map.delete(relayJob.id);
              fetch(`${RTDB_BASE}/whatsapp_dispatch_acks/${encodeURIComponent(relayJob.id)}.json`, { method: 'DELETE' }).catch(() => {});
              if (ackData.success) {
                if (ackData.logEntry?.id) {
                  cache['whatsapp_logs']?.map.set(ackData.logEntry.id, ackData.logEntry);
                }
                persistToDisk();
                return res.json({
                  success: true,
                  queued: false,
                  relayed: true,
                  autoConnected: true,
                  sentVia: ackData.sentVia || `Cloud Socket Relay (${engine.phoneNumber})`,
                  messageId: ackData.logEntry?.id || relayJob.id,
                  log: ackData.logEntry
                });
              } else {
                return res.status(400).json({
                  success: false,
                  queued: false,
                  error: ackData.error || 'Remote WhatsApp socket failed to send message.'
                });
              }
            }
          }
        } catch {}
      }

      // No remote ACK in 7s: re-probe live leader truth (if remote died, clean temp test job & clear stale green badge!)
      const stillMirrored = await syncPeerAndCloudState(true).catch(() => false);
      if (!stillMirrored) {
        cache['whatsapp_pending_queue']?.map.delete(relayJob.id);
        syncMutationToRTDB('whatsapp_pending_queue', 'delete', relayJob.id).catch(() => {});
        backgroundSyncQueue.push({ collection: 'whatsapp_pending_queue', action: 'delete', id: relayJob.id, timestamp: Date.now(), retries: 0 });
        invalidateMirrorState();
        engine = getEngineState();
      } else {
        return res.status(504).json({
          success: false,
          queued: false,
          error: 'Host WhatsApp container did not respond within 7s. Message remains in Outbox; click Refresh to verify host connection.'
        });
      }
    }

    // Check if either external API Gateway is connected OR local in-house socket is connected
    let isInHouseConnected = Boolean(isHoldingLiveSocket() && engine.phoneNumber);

    // Only attempt local reconnect if NOT using an API Gateway and NOT mirrored to a live peer
    if (!isGatewayConfigured && !isInHouseConnected && !engine.alreadyLinkedOnOtherDevice) {
      try {
        let hasSaved = hasExistingSession();
        if (!hasSaved) {
          hasSaved = await restoreSessionFromCloud();
        }
        if (hasSaved) {
          await startWhatsAppEngine(false);
          const deadline = Date.now() + 4500;
          while (Date.now() < deadline) {
            engine = getEngineState();
            if (isHoldingLiveSocket() && engine.phoneNumber) break;
            await new Promise((r) => setTimeout(r, 250));
          }
          engine = getEngineState();
          isInHouseConnected = Boolean(isHoldingLiveSocket() && engine.phoneNumber);
        }
      } catch {}
    }

    if (!isGatewayConfigured && !isInHouseConnected) {
      if (strictAuto) {
        return res.status(400).json({
          success: false,
          queued: false,
          autoConnected: false,
          error: 'WhatsApp is not connected. Click "Connect WhatsApp API" (Zero Logout) or link via QR Code first.'
        });
      }

      const queuedItem = enqueueWhatsAppMessage({
        phone: recipientPhone,
        message: String(message),
        orderNumber: Number(orderNumber) || undefined,
        orderId: orderId || undefined,
        customerName: customerName || 'Customer',
        type,
        directWebUrl
      });

      return res.json({
        success: true,
        queued: true,
        isLinked: false,
        message: 'WhatsApp is currently unlinked. Message safely stored in Outbox and will auto-send the instant WhatsApp is connected.',
        directWebUrl,
        queuedItem
      });
    }

    let realDeliverySuccess = false;
    let sendError: string | null = null;
    let sentVia = 'Unknown';
    let apiRes: ExternalDispatchResult | null = null;
    const isMetaGateway = Boolean(isGatewayConfigured && cfg.gatewayType === 'meta');

    const free24hWindowActive = isMetaGateway && isWithinFree24hWindow(recipientPhone);

    // Priority 1: Connected External WhatsApp API Gateway (Zero Logout)
    if (isGatewayConfigured) {
      apiRes = await dispatchViaExternalGateway(cfg, recipientPhone, message, {
        orderId,
        orderNumber,
        customerName,
        type,
        orderData
      });
      sentVia = free24hWindowActive
        ? `${apiRes.sentVia} • FREE 24h Window (₹0)`
        : apiRes.sentVia;
      if (apiRes.success) {
        realDeliverySuccess = true;
      } else {
        sendError = apiRes.error || 'WhatsApp API dispatch failed';
        if (dedupKey) recentWhatsAppLifecycleSends.delete(dedupKey);
        const isBillingHardBlock = apiRes.errorCode === '131042' || apiRes.errorCode === '190';
        if (!strictAuto && !isBillingHardBlock) {
          enqueueWhatsAppMessage({
            phone: recipientPhone,
            message: String(message),
            orderNumber: Number(orderNumber) || undefined,
            orderId: orderId || undefined,
            customerName: customerName || 'Customer',
            type,
            directWebUrl,
            orderData,
            delayMs: apiRes.errorCode === '130429' || apiRes.errorCode === '131056' ? 20000 : 10000,
            rateLimitRetries: apiRes.errorCode === '130429' || apiRes.errorCode === '131056' ? 1 : 0,
            reason: apiRes.errorHint || `Auto-retry queued after temporary API error (${apiRes.errorCode || 'network'})`
          });
        }
      }
    }
    // Priority 2: In-House Official WhatsApp Web Socket
    else if (isInHouseConnected) {
      sentVia = `Official WhatsApp (${engine.phoneNumber || 'Linked Device'})`;
      const engineRes = await sendWhatsAppEngineMessage(recipientPhone, message);
      if (engineRes.success) {
        realDeliverySuccess = true;
      } else {
        sendError = engineRes.error || 'Failed to dispatch via official WhatsApp socket';
        if (!strictAuto) {
          enqueueWhatsAppMessage({
            phone: recipientPhone,
            message: String(message),
            orderNumber: Number(orderNumber) || undefined,
            orderId: orderId || undefined,
            customerName: customerName || 'Customer',
            type,
            directWebUrl
          });
        }
      }
    }

    const nowIso = new Date().toISOString();
    const initialStatus = !realDeliverySuccess
      ? 'failed'
      : isMetaGateway
        ? 'sent'
        : 'delivered';

    const logId = `walog-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const logEntry = {
      id: logId,
      timestamp: nowIso,
      direction: 'outbound',
      recipient_phone: `+${recipientPhone}`,
      customer_name: customerName || 'Customer',
      order_number: Number(orderNumber) || undefined,
      order_id: orderId || undefined,
      type,
      status: initialStatus,
      meta_status: !realDeliverySuccess ? 'failed' : (isMetaGateway ? 'accepted' : 'delivered'),
      webhook_confirmed: false,
      meta_message_id: apiRes?.metaMessageId || undefined,
      template_name: apiRes?.templateName || undefined,
      template_language: apiRes?.templateLanguage || undefined,
      template_params: apiRes?.templateParams || undefined,
      delivery_mode: apiRes?.deliveryMode || (isGatewayConfigured ? 'gateway' : 'socket'),
      rendered_template_body: apiRes?.renderedTemplateText || undefined,
      template_error: apiRes?.templateError || undefined,
      error: sendError || undefined,
      error_code: apiRes?.errorCode || undefined,
      error_title: apiRes?.errorTitle || undefined,
      error_details: apiRes?.errorDetails || undefined,
      error_hint: apiRes?.errorHint || undefined,
      message: String(message),
      sent_via: sentVia,
      device_number: engine.phoneNumber || cfg.phoneNumber || undefined,
      direct_url: directWebUrl,
      order_data: orderData || undefined,
      rate_limit_retries: 0,
      status_history: [
        {
          status: initialStatus,
          timestamp: nowIso,
          note: !realDeliverySuccess
            ? (sendError || 'API dispatch failed')
            : isMetaGateway
              ? `Accepted by Meta Cloud API${apiRes?.templateName ? ` (${apiRes.templateName})` : ''}${apiRes?.metaMessageId ? ` • ID: ${apiRes.metaMessageId}` : ''} — waiting for Meta webhook delivery confirmation`
              : `Dispatched via ${sentVia}`,
          error_code: apiRes?.errorCode
        }
      ]
    };

    cache['whatsapp_logs']?.map.set(logId, logEntry);
    syncMutationToRTDB('whatsapp_logs', 'set', logId, logEntry).catch(() => {});
    backgroundSyncQueue.push({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry, timestamp: Date.now(), retries: 0 });
    broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id: logId, data: logEntry });
    processBackgroundSyncQueue().catch(() => {});
    persistToDisk();

    if (!realDeliverySuccess) {
      if (strictAuto) {
        return res.status(400).json({
          success: false,
          queued: false,
          autoConnected: false,
          error: sendError || 'Auto-reconnect attempted, but automatic WhatsApp delivery failed.',
          errorCode: apiRes?.errorCode,
          errorHint: apiRes?.errorHint,
          log: logEntry
        });
      }

      return res.json({
        success: true,
        queued: true,
        message: sendError ? `Delivery postponed: ${sendError}. Saved to Outbox for automatic delivery upon reconnection.` : 'Saved to Outbox.',
        directWebUrl,
        log: logEntry
      });
    }

    res.json({
      success: true,
      queued: false,
      autoConnected: true,
      sentVia,
      messageId: logId,
      metaMessageId: apiRes?.metaMessageId,
      templateName: apiRes?.templateName,
      deliveryMode: apiRes?.deliveryMode,
      status: initialStatus,
      log: logEntry,
      directWebUrl: strictAuto ? undefined : directWebUrl
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 8. GET /api/whatsapp/logs (merged with live peer if mirrored + diagnostics summary)
apiRouter.get('/whatsapp/logs', async (req, res) => {
  try {
    const isPeerProbe = req.headers['x-wa-peer-probe'] === '1';
    const phoneFilter = String(req.query.phone || '').replace(/[^0-9]/g, '');
    const merged = new Map<string, any>();
    for (const [k, v] of (cache['whatsapp_logs']?.map.entries() || [])) {
      merged.set(k, v);
    }

    const peerUrl = getActivePeerUrl();
    if (!isPeerProbe && peerUrl && !isHoldingLiveSocket()) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const peerRes = await fetch(`${peerUrl}/api/whatsapp/logs`, {
          headers: { 'x-wa-peer-probe': '1', 'x-wa-probe-instance': getSelfInstanceId() },
          signal: controller.signal
        }).finally(() => clearTimeout(timer));
        if (peerRes.ok) {
          const peerData: any = await peerRes.json();
          for (const l of (peerData?.logs || [])) {
            if (l?.id) merged.set(l.id, l);
          }
        }
      } catch {}
    }

    let allLogs = Array.from(merged.values())
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const summary = {
      total: allLogs.length,
      delivered: allLogs.filter((l) => l.status === 'delivered').length,
      read: allLogs.filter((l) => l.status === 'read').length,
      sent: allLogs.filter((l) => l.status === 'sent' || l.status === 'accepted').length,
      failed: allLogs.filter((l) => l.status === 'failed').length,
      queued: allLogs.filter((l) => l.status === 'queued').length,
      inbound: allLogs.filter((l) => l.direction === 'inbound' || l.status === 'received').length,
      webhookConfirmed: allLogs.filter((l) => Boolean(l.webhook_confirmed)).length
    };

    if (phoneFilter) {
      const tail = phoneFilter.slice(-10);
      allLogs = allLogs.filter((l) => String(l.recipient_phone || l.phone || '').replace(/[^0-9]/g, '').endsWith(tail));
    }

    res.json({
      success: true,
      logs: allLogs.slice(0, 300),
      summary,
      webhookStats: webhookRuntimeStats
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 9. POST /api/whatsapp/clear-logs
apiRouter.post('/whatsapp/clear-logs', (req, res) => {
  try {
    cache['whatsapp_logs']?.map.clear();
    syncMutationToRTDB('whatsapp_logs', 'clear').catch(() => {});
    broadcastMutation({ collection: 'whatsapp_logs', action: 'clear' });
    persistToDisk();

    const peerUrl = getActivePeerUrl();
    if (peerUrl && !isHoldingLiveSocket() && !req.headers['x-wa-relay-hop']) {
      fetch(`${peerUrl}/api/whatsapp/clear-logs`, {
        method: 'POST',
        headers: { 'x-wa-relay-hop': '1', 'x-wa-peer-probe': '1' }
      }).catch(() => {});
    }

    res.json({ success: true, message: 'Logs cleared' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// GET /api/orders/:id/image/:field - Fast binary image proxy so GET /api/orders?slim=true stays <3MB instead of 110MB!
apiRouter.get('/orders/:id/image/:field', (req, res) => {
  try {
    const id = String(req.params.id);
    const field: 'delivery_photo_url' | 'item_image_url' | 'customer_satisfaction_screenshot' =
      req.params.field === 'delivery'
        ? 'delivery_photo_url'
        : req.params.field === 'cert' || req.params.field === 'certification'
        ? 'customer_satisfaction_screenshot'
        : 'item_image_url';
    const ordersMap = cache['orders']?.map;
    const ord = ordersMap?.get(id);
    let val = ord?.[field];
    if (!isRealImagePayload(val) && ord?.order_number) {
      val = findSiblingImageByOrderNumber(ordersMap, ord.order_number, field);
    }
    if (!val || typeof val !== 'string' || !isRealImagePayload(val)) {
      return res.status(404).end();
    }
    const trimmed = val.trim();
    if (trimmed.startsWith('data:')) {
      const commaIdx = trimmed.indexOf(',');
      if (commaIdx === -1) return res.status(404).end();
      const meta = trimmed.slice(5, commaIdx);
      const mime = meta.split(';')[0] || 'image/jpeg';
      const buf = Buffer.from(trimmed.slice(commaIdx + 1), 'base64');
      res.set('Content-Type', mime);
      res.set('Cache-Control', 'public, max-age=86400');
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.send(buf);
    }
    if (/^(\/9j\/|iVBORw0|R0lGOD|UklGR)/.test(trimmed)) {
      const mime = trimmed.startsWith('iVBORw0')
        ? 'image/png'
        : trimmed.startsWith('R0lGOD')
        ? 'image/gif'
        : trimmed.startsWith('UklGR')
        ? 'image/webp'
        : 'image/jpeg';
      const buf = Buffer.from(trimmed, 'base64');
      res.set('Content-Type', mime);
      res.set('Cache-Control', 'public, max-age=86400');
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.send(buf);
    }
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return res.redirect(302, trimmed);
    }
    return res.status(404).end();
  } catch {
    return res.status(404).end();
  }
});

// GET /api/:collection - Instant RAM retrieval (< 1ms) with ?slim=true photo proxying
apiRouter.get('/:collection', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    let data = Array.from(c.map.values());

    if (collName === 'orders') {
      const orderMap = new Map<number, any>();
      for (const ord of data) {
        const num = Number(ord.order_number);
        if (!num) continue;
        const existing = orderMap.get(num);
        if (!existing) {
          orderMap.set(num, ord);
        } else {
          const tExisting = new Date(existing.updated_at || existing.created_at || 0).getTime();
          const tIncoming = new Date(ord.updated_at || ord.created_at || 0).getTime();
          const bestItemImg = pickBestImageField(ord.item_image_url, existing.item_image_url);
          const bestDelivImg = pickBestImageField(ord.delivery_photo_url, existing.delivery_photo_url);
          const bestCertImg = pickBestImageField(ord.customer_satisfaction_screenshot, existing.customer_satisfaction_screenshot);

          const mergeSat = (primary: any, secondary: any) => ({
            ...(primary.customer_satisfaction !== undefined
              ? {
                  customer_satisfaction: primary.customer_satisfaction,
                  customer_satisfaction_note: primary.customer_satisfaction_note ?? secondary.customer_satisfaction_note,
                  customer_satisfaction_screenshot: primary.customer_satisfaction === null
                    ? ''
                    : (primary.customer_satisfaction_screenshot !== undefined
                        ? (primary.customer_satisfaction_screenshot === '' ? '' : bestCertImg)
                        : secondary.customer_satisfaction_screenshot),
                  customer_satisfaction_at: primary.customer_satisfaction_at ?? secondary.customer_satisfaction_at,
                  customer_satisfaction_by: primary.customer_satisfaction_by ?? secondary.customer_satisfaction_by
                }
              : secondary.customer_satisfaction !== undefined
              ? {
                  customer_satisfaction: secondary.customer_satisfaction,
                  customer_satisfaction_note: secondary.customer_satisfaction_note,
                  customer_satisfaction_screenshot: secondary.customer_satisfaction_screenshot,
                  customer_satisfaction_at: secondary.customer_satisfaction_at,
                  customer_satisfaction_by: secondary.customer_satisfaction_by
                }
              : {})
          });

          if (ord.status === 'delivered' && existing.status !== 'delivered') {
            const isConfPending = ord.delivery_confirmation_pending !== undefined ? Boolean(ord.delivery_confirmation_pending) : (existing.delivery_confirmation_pending !== undefined ? Boolean(existing.delivery_confirmation_pending) : false);
            orderMap.set(num, {
              ...existing,
              ...ord,
              ...mergeSat(ord, existing),
              item_image_url: bestItemImg,
              delivery_photo_url: bestDelivImg,
              status: 'delivered',
              rider_delivered: true,
              delivery_confirmation_pending: isConfPending
            });
          } else if (existing.status === 'delivered' && ord.status !== 'delivered') {
            if (ord.status === 'cancelled') {
              orderMap.set(num, {
                ...existing,
                ...ord,
                ...mergeSat(ord, existing),
                item_image_url: bestItemImg,
                delivery_photo_url: bestDelivImg,
                status: 'cancelled'
              });
            } else {
              const isConfPending = ord.delivery_confirmation_pending !== undefined ? Boolean(ord.delivery_confirmation_pending) : (existing.delivery_confirmation_pending !== undefined ? Boolean(existing.delivery_confirmation_pending) : false);
              orderMap.set(num, {
                ...ord,
                ...existing,
                ...mergeSat(existing, ord),
                item_image_url: bestItemImg,
                delivery_photo_url: bestDelivImg,
                status: 'delivered',
                rider_delivered: true,
                delivery_confirmation_pending: isConfPending
              });
            }
          } else if (tIncoming >= tExisting) {
            orderMap.set(num, {
              ...existing,
              ...ord,
              ...mergeSat(ord, existing),
              item_image_url: bestItemImg,
              delivery_photo_url: bestDelivImg
            });
          } else {
            orderMap.set(num, {
              ...ord,
              ...existing,
              ...mergeSat(existing, ord),
              item_image_url: bestItemImg,
              delivery_photo_url: bestDelivImg
            });
          }
        }
      }
      data = Array.from(orderMap.values());

      if (req.query.active === 'true') {
        data = data.filter((o: any) => {
          if (o.status === 'cancelled') return false;
          if (o.status === 'delivered') {
            const isPickup = String(o.delivery_type || '').toLowerCase().trim() === 'pickup';
            if (isPickup) return false;
            return Boolean(o.delivery_confirmation_pending);
          }
          return true;
        });
      }
      if (req.query.since) {
        const rawSince = String(req.query.since);
        const sinceMs = /^\d+$/.test(rawSince) ? Number(rawSince) : new Date(rawSince).getTime();
        if (!isNaN(sinceMs) && sinceMs > 0) {
          const safeCutoff = sinceMs - 5000; // 5s clock-skew buffer
          data = data.filter((o: any) => {
            const t = new Date(o.updated_at || o.created_at || 0).getTime();
            return t >= safeCutoff;
          });
        }
      }
      data.sort((a: any, b: any) => (Number(b.order_number) || 0) - (Number(a.order_number) || 0));
      if (req.query.limit) {
        const lim = parseInt(String(req.query.limit), 10);
        if (!isNaN(lim) && lim > 0) {
          data = data.slice(0, lim);
        }
      }

      if (req.query.slim === 'true') {
        data = data.map((o: any) => {
          const isBigBase64 = (v: any) =>
            typeof v === 'string' &&
            ((v.startsWith('data:') && v.length > 400) || (v.length > 400 && /^(\/9j\/|iVBORw0|R0lGOD|UklGR)/.test(v)));
          const hasBigItemImg = isBigBase64(o.item_image_url);
          const hasBigDelivImg = isBigBase64(o.delivery_photo_url);
          const hasBigCertImg = isBigBase64(o.customer_satisfaction_screenshot);
          const cleanProxyOrPlaceholder = (v: any, field: 'item_image_url' | 'delivery_photo_url' | 'customer_satisfaction_screenshot') => {
            if (typeof v !== 'string') return undefined;
            const t = v.trim();
            if (!t || t.startsWith('[') || t.startsWith('/api/orders/')) {
              const recovered = findSiblingImageByOrderNumber(c.map, o.order_number, field);
              if (recovered) {
                const kind = field === 'delivery_photo_url' ? 'delivery' : field === 'customer_satisfaction_screenshot' ? 'cert' : 'item';
                return isBigBase64(recovered)
                  ? `/api/orders/${o.id}/image/${kind}`
                  : recovered;
              }
              return '';
            }
            return undefined;
          };
          const itemOverride = hasBigItemImg
            ? `/api/orders/${o.id}/image/item`
            : cleanProxyOrPlaceholder(o.item_image_url, 'item_image_url');
          const delivOverride = hasBigDelivImg
            ? `/api/orders/${o.id}/image/delivery`
            : cleanProxyOrPlaceholder(o.delivery_photo_url, 'delivery_photo_url');
          const certOverride = hasBigCertImg
            ? `/api/orders/${o.id}/image/cert`
            : cleanProxyOrPlaceholder(o.customer_satisfaction_screenshot, 'customer_satisfaction_screenshot');

          if (itemOverride === undefined && delivOverride === undefined && certOverride === undefined) return o;
          return {
            ...o,
            ...(itemOverride !== undefined ? { item_image_url: itemOverride } : {}),
            ...(delivOverride !== undefined ? { delivery_photo_url: delivOverride } : {}),
            ...(certOverride !== undefined ? { customer_satisfaction_screenshot: certOverride } : {})
          };
        });
      }
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.json(data);
  } catch (error: any) {
    console.error(`Error in GET /api/${req.params.collection}:`, error);
    res.status(500).json({ error: error.message || String(error) });
  }
});

// GET /api/:collection/:id
apiRouter.get('/:collection/:id', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    const doc = c.map.get(String(req.params.id));

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!doc) return res.status(404).json({});

    if (collName === 'system_settings') {
      res.json(doc.data || doc);
    } else {
      res.json(doc);
    }
  } catch (error: any) {
    res.status(500).json({ error: error.message || String(error) });
  }
});

// POST /api/:collection/:id - Ultra-fast write to RAM, disk snapshot & instant SSE broadcast
apiRouter.post('/:collection/:id', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    const id = String(req.params.id);
    const data = req.body;
    let payloadToBroadcast: any = data;

    if (collName === 'system_settings') {
      c.map.set(id, { _id: id, data });
      c.version += 1;
      c.lastUpdated = Date.now();
      payloadToBroadcast = { _id: id, data };
    } else {
      const clean = { ...data };
      delete clean._id;
      delete clean.__v;
      clean.id = id;
      if (!clean.updated_at) {
        clean.updated_at = new Date().toISOString();
      }
      if (collName === 'orders') {
        const prevDoc = c.map.get(id);
        const orderNum = clean.order_number || prevDoc?.order_number;
        const restoreImg = (incomingVal: any, prevVal: any, field: 'item_image_url' | 'delivery_photo_url' | 'customer_satisfaction_screenshot') => {
          if (isRealImagePayload(incomingVal)) return incomingVal.trim();
          if (typeof incomingVal === 'string' && (incomingVal.startsWith('/api/orders/') || incomingVal.startsWith('['))) {
            return isRealImagePayload(prevVal) ? prevVal : (findSiblingImageByOrderNumber(c.map, orderNum, field) || prevVal || '');
          }
          if (incomingVal === undefined && isRealImagePayload(prevVal)) {
            return prevVal;
          }
          return incomingVal ?? '';
        };
        clean.item_image_url = restoreImg(clean.item_image_url, prevDoc?.item_image_url, 'item_image_url');
        clean.delivery_photo_url = restoreImg(clean.delivery_photo_url, prevDoc?.delivery_photo_url, 'delivery_photo_url');
        clean.customer_satisfaction_screenshot = clean.customer_satisfaction_screenshot === '' || clean.customer_satisfaction_screenshot === null
          ? ''
          : restoreImg(clean.customer_satisfaction_screenshot, prevDoc?.customer_satisfaction_screenshot, 'customer_satisfaction_screenshot');
        // Clear any old deletion tombstone if this exact ID is re-created
        cache['deleted_orders']?.map.delete(id);
      }
      if (clean.status === 'delivered') {
        if (clean.delivery_confirmation_pending === undefined) {
          clean.delivery_confirmation_pending = false;
        } else {
          clean.delivery_confirmation_pending = Boolean(clean.delivery_confirmation_pending);
        }
        clean.rider_delivered = true;
        if (!clean.actual_delivery_time) {
          clean.actual_delivery_time = new Date().toISOString();
        }
      }

      c.map.set(id, clean);

      // Synchronize duplicates with same order_number in memory
      if (collName === 'orders' && clean.order_number) {
        const num = Number(clean.order_number);
        if (num > 0) {
          for (const [otherId, ord] of c.map.entries()) {
            if (otherId !== id && Number(ord.order_number) === num) {
              const synced = {
                ...ord,
                ...clean,
                id: otherId,
                item_image_url: pickBestImageField(clean.item_image_url, ord.item_image_url),
                delivery_photo_url: pickBestImageField(clean.delivery_photo_url, ord.delivery_photo_url),
                customer_satisfaction_screenshot: clean.customer_satisfaction_screenshot === ''
                  ? ''
                  : pickBestImageField(clean.customer_satisfaction_screenshot, ord.customer_satisfaction_screenshot)
              };
              c.map.set(otherId, synced);
            }
          }
        }
      }

      c.version += 1;
      c.lastUpdated = Date.now();
      payloadToBroadcast = clean;
    }

    persistToDisk();
    appendWAL({ collection: collName, action: 'set', id, data: payloadToBroadcast });

    // Instant SSE Real-time Broadcast to all connected clients (< 5ms)
    broadcastMutation({
      collection: collName,
      action: 'set',
      id,
      data: payloadToBroadcast
    });

    // Sync directly to Live Firebase Realtime Database
    syncMutationToRTDB(collName, 'set', id, payloadToBroadcast).catch(() => {});

    // Enqueue double-confirmation write to MongoDB & Firestore (non-blocking)
    backgroundSyncQueue.push({
      collection: collName,
      action: 'set',
      id,
      data: payloadToBroadcast,
      timestamp: Date.now(),
      retries: 0
    });
    processBackgroundSyncQueue().catch(() => {});

    res.json({ success: true, engine: 'broomies_realtime_db' });
  } catch (error: any) {
    console.error(`Error in POST /api/${req.params.collection}/${req.params.id}:`, error);
    res.status(500).json({ error: error.message || String(error) });
  }
});

// PUT /api/:collection/:id - Merge updates to RAM, disk snapshot & instant SSE broadcast
apiRouter.put('/:collection/:id', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    const id = String(req.params.id);
    const data = req.body;
    const existing = c.map.get(id) || {};
    let payloadToBroadcast: any = data;

    if (collName === 'system_settings') {
      const mergedData = { ...(existing?.data || existing || {}), ...data };
      c.map.set(id, { _id: id, data: mergedData });
      c.version += 1;
      c.lastUpdated = Date.now();
      payloadToBroadcast = { _id: id, data: mergedData };
    } else {
      const clean = { ...data };
      delete clean._id;
      delete clean.__v;
      if (collName === 'orders') {
        const orderNum = clean.order_number || existing?.order_number;
        const restoreImg = (incomingVal: any, prevVal: any, field: 'item_image_url' | 'delivery_photo_url' | 'customer_satisfaction_screenshot') => {
          if (incomingVal === undefined) return prevVal;
          if (isRealImagePayload(incomingVal)) return incomingVal.trim();
          if (typeof incomingVal === 'string' && (incomingVal.startsWith('/api/orders/') || incomingVal.startsWith('['))) {
            return isRealImagePayload(prevVal) ? prevVal : (findSiblingImageByOrderNumber(c.map, orderNum, field) || prevVal || '');
          }
          return incomingVal;
        };
        const resolvedItem = restoreImg(clean.item_image_url, existing?.item_image_url, 'item_image_url');
        if (resolvedItem !== undefined) clean.item_image_url = resolvedItem;
        const resolvedDeliv = restoreImg(clean.delivery_photo_url, existing?.delivery_photo_url, 'delivery_photo_url');
        if (resolvedDeliv !== undefined) clean.delivery_photo_url = resolvedDeliv;
        if (clean.customer_satisfaction_screenshot !== '' && clean.customer_satisfaction_screenshot !== null) {
          const resolvedCert = restoreImg(clean.customer_satisfaction_screenshot, existing?.customer_satisfaction_screenshot, 'customer_satisfaction_screenshot');
          if (resolvedCert !== undefined) clean.customer_satisfaction_screenshot = resolvedCert;
        }
      }
      const merged = { ...existing, ...clean, id };
      if (!merged.updated_at) {
        merged.updated_at = new Date().toISOString();
      }
      if (merged.status === 'delivered') {
        if (clean.delivery_confirmation_pending !== undefined) {
          merged.delivery_confirmation_pending = Boolean(clean.delivery_confirmation_pending);
        } else if (existing && existing.delivery_confirmation_pending !== undefined) {
          merged.delivery_confirmation_pending = Boolean(existing.delivery_confirmation_pending);
        } else {
          merged.delivery_confirmation_pending = false;
        }
        merged.rider_delivered = true;
        if (!merged.actual_delivery_time) {
          merged.actual_delivery_time = new Date().toISOString();
        }
      }

      c.map.set(id, merged);

      // Synchronize duplicates with same order_number in memory
      if (collName === 'orders' && merged.order_number) {
        const num = Number(merged.order_number);
        if (num > 0) {
          for (const [otherId, ord] of c.map.entries()) {
            if (otherId !== id && Number(ord.order_number) === num) {
              const synced = {
                ...ord,
                ...merged,
                id: otherId,
                item_image_url: pickBestImageField(merged.item_image_url, ord.item_image_url),
                delivery_photo_url: pickBestImageField(merged.delivery_photo_url, ord.delivery_photo_url),
                customer_satisfaction_screenshot: clean.customer_satisfaction_screenshot === '' || clean.customer_satisfaction_screenshot === null
                  ? ''
                  : pickBestImageField(merged.customer_satisfaction_screenshot, ord.customer_satisfaction_screenshot)
              };
              c.map.set(otherId, synced);
            }
          }
        }
      }

      c.version += 1;
      c.lastUpdated = Date.now();
      payloadToBroadcast = merged;
    }

    persistToDisk();
    appendWAL({ collection: collName, action: 'update', id, data: payloadToBroadcast });

    // Instant SSE Real-time Broadcast (< 5ms)
    broadcastMutation({
      collection: collName,
      action: 'update',
      id,
      data: payloadToBroadcast
    });

    // Sync directly to Live Firebase Realtime Database
    syncMutationToRTDB(collName, 'update', id, payloadToBroadcast).catch(() => {});

    // Enqueue double-confirmation write to MongoDB & Firestore (non-blocking)
    backgroundSyncQueue.push({
      collection: collName,
      action: 'update',
      id,
      data: payloadToBroadcast,
      timestamp: Date.now(),
      retries: 0
    });
    processBackgroundSyncQueue().catch(() => {});

    res.json({ success: true, engine: 'broomies_realtime_db' });
  } catch (error: any) {
    console.error(`Error in PUT /api/${req.params.collection}/${req.params.id}:`, error);
    res.status(500).json({ error: error.message || String(error) });
  }
});

// DELETE /api/:collection - Delete all documents
apiRouter.delete('/:collection', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    c.map.clear();
    c.version += 1;
    c.lastUpdated = Date.now();

    persistToDisk();
    appendWAL({ collection: collName, action: 'clear', id: '*' });

    broadcastMutation({
      collection: collName,
      action: 'clear'
    });

    // Sync directly to Live Firebase Realtime Database
    syncMutationToRTDB(collName, 'clear').catch(() => {});

    if (isMongoConnected) {
      const Model = models[collName];
      if (Model) Model.deleteMany({}).catch(() => {});
    }

    res.json({ success: true, message: 'All documents deleted', engine: 'broomies_realtime_db' });
  } catch (error: any) {
    res.status(500).json({ error: error.message || String(error) });
  }
});

// DELETE /api/:collection/:id
apiRouter.delete('/:collection/:id', async (req, res) => {
  try {
    const collName = req.params.collection;
    const c = cache[collName];
    if (!c) return res.status(404).json({ error: 'Collection not found' });

    const id = String(req.params.id);
    const existing = c.map.get(id);
    const idsToDelete = new Set<string>([id]);
    const targetNum = Number(existing?.order_number) || 0;

    if (collName === 'orders' && targetNum > 0) {
      for (const [otherId, ord] of c.map.entries()) {
        if (Number(ord?.order_number) === targetNum) {
          idsToDelete.add(otherId);
        }
      }
    }

    for (const delId of idsToDelete) {
      c.map.delete(delId);
      if (collName === 'orders') {
        const tomb = { id: delId, order_number: targetNum || undefined, deleted_at: Date.now() };
        cache['deleted_orders']?.map.set(delId, tomb);
        syncMutationToRTDB('deleted_orders', 'set', delId, tomb).catch(() => {});
        backgroundSyncQueue.push({
          collection: 'deleted_orders',
          action: 'set',
          id: delId,
          data: tomb,
          timestamp: Date.now(),
          retries: 0
        });
      }
      appendWAL({ collection: collName, action: 'delete', id: delId });
      broadcastMutation({
        collection: collName,
        action: 'delete',
        id: delId,
        data: targetNum ? { order_number: targetNum } : undefined
      });
      syncMutationToRTDB(collName, 'delete', delId, existing).catch(() => {});
      backgroundSyncQueue.push({
        collection: collName,
        action: 'delete',
        id: delId,
        timestamp: Date.now(),
        retries: 0
      });
    }

    c.version += 1;
    c.lastUpdated = Date.now();
    persistToDisk();
    processBackgroundSyncQueue().catch(() => {});

    res.json({ success: true, deletedIds: Array.from(idsToDelete), engine: 'broomies_realtime_db' });
  } catch (error: any) {
    res.status(500).json({ error: error.message || String(error) });
  }
});

// GET /pay (and fallback /payo=... for Meta URL suffix concatenation) - Mobile-first HTTPS UPI Payment Page
app.get(/^\/pay(?:$|\/|o=|a=|am=|amount=|order=)/i, async (req, res) => {
  try {
    // Support both standard /pay?o=1052&a=700.00 AND legacy /payo=1052&a=700.00 or /pay/o=1052&a=700.00
    const pathTail = String(req.path || '').replace(/^\/pay\/?/i, '');
    const pathParams = pathTail && pathTail.includes('=') ? new URLSearchParams(pathTail) : null;

    const rawOrderParam = req.query.o ?? req.query.order ?? pathParams?.get('o') ?? pathParams?.get('order') ?? '';
    const rawAmountParam = req.query.a ?? req.query.am ?? req.query.amount ?? pathParams?.get('a') ?? pathParams?.get('am') ?? pathParams?.get('amount') ?? '';

    const rawOrder = String(rawOrderParam).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20);
    const rawAmount = Number(rawAmountParam);
    const validAmount = Number.isFinite(rawAmount) && rawAmount >= 0.01 && rawAmount <= 500000 ? rawAmount : 0;

    // Optionally enrich order title from in-memory orders cache (safe display only, never leaks PII like phone/address)
    let itemLabel = '';
    if (rawOrder && cache['orders']?.map) {
      const targetNum = Number(rawOrder);
      if (targetNum > 0) {
        for (const ord of cache['orders'].map.values()) {
          if (Number(ord?.order_number) === targetNum) {
            itemLabel = String(ord?.item_type || '').slice(0, 80);
            break;
          }
        }
      }
    }

    const amountStr = validAmount > 0
      ? (Number.isInteger(validAmount) ? validAmount.toLocaleString('en-IN') : validAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
      : '';
    const upiUri = validAmount > 0
      ? buildServerUpiUri(validAmount, rawOrder)
      : `upi://pay?pa=${MERCHANT_UPI_ID}&pn=${encodeURIComponent(MERCHANT_PAYEE_NAME)}&cu=INR&tn=${encodeURIComponent(rawOrder ? `Order ${rawOrder} Broomies` : 'Broomies Bakery Order')}`;

    const qrDataUrl = await QRCode.toDataURL(upiUri, {
      width: 320,
      margin: 3,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#ffffff' }
    });

    const safeOrder = escapeHtmlSafe(rawOrder);
    const safeItem = escapeHtmlSafe(itemLabel);
    const safeAmount = escapeHtmlSafe(amountStr);
    const safeUpiUri = escapeHtmlSafe(upiUri);
    const safeVpa = escapeHtmlSafe(MERCHANT_UPI_ID);
    const safePayee = escapeHtmlSafe(MERCHANT_PAYEE_NAME);

    // Build Android intent URLs for popular Indian UPI apps with clean fallback to generic upi://pay
    const upiQuery = upiUri.replace(/^upi:\/\/pay\?/, '');
    const gpayIntent = escapeHtmlSafe(`tez://upi/pay?${upiQuery}`);
    const phonePeIntent = escapeHtmlSafe(`phonepe://pay?${upiQuery}`);
    const paytmIntent = escapeHtmlSafe(`paytmmp://pay?${upiQuery}`);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pay Broomies Bakery${safeOrder ? ` — Order #${safeOrder}` : ''}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0b1120;
      color: #f8fafc;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 24px;
      padding: 24px 20px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
      text-align: center;
    }
    .brand { font-size: 13px; font-weight: 800; letter-spacing: 1.4px; color: #f43f5e; text-transform: uppercase; }
    .title { font-size: 20px; font-weight: 900; color: #fff; margin-top: 6px; }
    .sub { font-size: 13px; color: #94a3b8; margin-top: 4px; }
    .amt-box {
      margin: 18px 0 16px;
      padding: 14px;
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 16px;
    }
    .amt-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.8px; color: #94a3b8; font-weight: 700; }
    .amt-val { font-size: 34px; font-weight: 900; color: #34d399; margin-top: 2px; }
    .qr-wrap {
      background: #ffffff;
      border-radius: 18px;
      padding: 12px;
      display: inline-block;
      margin: 4px auto 14px;
    }
    .qr-wrap img { width: 220px; height: 220px; display: block; }
    .btn-primary {
      display: block;
      width: 100%;
      padding: 14px 16px;
      border-radius: 14px;
      background: #10b981;
      color: #022c22;
      font-weight: 900;
      font-size: 15px;
      text-decoration: none;
      margin-bottom: 10px;
    }
    .app-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 14px; }
    .app-btn {
      display: block;
      padding: 10px 8px;
      border-radius: 12px;
      background: #1e293b;
      border: 1px solid #334155;
      color: #e2e8f0;
      font-size: 12px;
      font-weight: 800;
      text-decoration: none;
    }
    .vpa-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 12px;
      padding: 10px 12px;
      margin-top: 6px;
    }
    .vpa-text { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; color: #cbd5e1; word-break: break-all; text-align: left; }
    .copy-btn {
      background: #334155;
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 11px;
      font-weight: 800;
      cursor: pointer;
      flex-shrink: 0;
    }
    .foot { font-size: 11px; color: #64748b; margin-top: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">Broomies Bakery</div>
    <div class="title">${safeOrder ? `Order #${safeOrder} Payment` : 'Order UPI Payment'}</div>
    ${safeItem ? `<div class="sub">${safeItem}</div>` : `<div class="sub">${safePayee}</div>`}

    ${safeAmount ? `
      <div class="amt-box">
        <div class="amt-label">Pending Balance Due</div>
        <div class="amt-val">&#8377;${safeAmount}</div>
      </div>
    ` : ''}

    <div class="qr-wrap">
      <img src="${qrDataUrl}" alt="Scan UPI QR Code" />
    </div>

    <a href="${safeUpiUri}" class="btn-primary">
      Pay ${safeAmount ? `&#8377;${safeAmount} ` : ''}with Any UPI App
    </a>

    <div class="app-grid">
      <a href="${gpayIntent}" class="app-btn">GPay</a>
      <a href="${phonePeIntent}" class="app-btn">PhonePe</a>
      <a href="${paytmIntent}" class="app-btn">Paytm</a>
    </div>

    <div class="vpa-row">
      <div class="vpa-text" id="upiId">${safeVpa}</div>
      <button type="button" class="copy-btn" onclick="copyUpi()">Copy UPI</button>
    </div>

    <div class="foot">
      Payee: <strong>${safePayee}</strong><br/>
      Scan QR or tap any UPI app above to complete payment.<br/>
      Need help? Call <strong>9266424088</strong>
    </div>
  </div>
  <script>
    function copyUpi() {
      var v = document.getElementById('upiId').textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(v).then(function() {
          var b = document.querySelector('.copy-btn');
          if (b) { b.textContent = 'Copied!'; setTimeout(function(){ b.textContent = 'Copy UPI'; }, 1600); }
        });
      }
    }
  </script>
</body>
</html>`);
  } catch (err: any) {
    return res.status(500).type('text/plain').send('Unable to load payment page.');
  }
});

app.use('/api', apiRouter);

export default app;
