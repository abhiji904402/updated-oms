import express from 'express';
import cors from 'cors';
import compression from 'compression';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import https from 'https';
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
app.use(express.json({ limit: '50mb' }));

const MONGODB_URI = process.env.MONGODB_URI;

// =========================================================================
// BROOMIES REALTIME DATABASE ENGINE (BRDB)
// In-Memory RAM + Write-Ahead Log + Disk Snapshot + Double Confirmation Queue
// =========================================================================

const DATA_DIR = path.join(process.cwd(), '.data');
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
  'whatsapp_pending_queue': { map: new Map(), version: 1, lastUpdated: 0, isReady: false }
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
  field: 'item_image_url' | 'delivery_photo_url'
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
          if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('INVALID_ARGUMENT') || msg.includes('exceeds the limit')) {
            isFirestoreConnected = false;
            setTimeout(() => {
              isFirestoreConnected = true;
            }, 10 * 60 * 1000);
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
// AUTHORITATIVE SERVER FIRESTORE BRIDGE
// Connects to Firestore 'broomies-v2' on high-speed server network.
// Keeps in-memory cache synchronized with Firestore in real-time.
// =========================================================================
let firestoreDb: any = null;
let isFirestoreConnected = false;

async function tryConnectFirestore() {
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return;
    const raw = fs.readFileSync(configPath, 'utf-8');
    const config = JSON.parse(raw);
    const { initializeApp, getApps } = await import('firebase/app');
    const {
      getFirestore,
      initializeFirestore,
      collection,
      onSnapshot,
      doc,
      getDoc,
      getDocFromServer,
      setDoc,
      deleteDoc,
      setLogLevel
    } = await import('firebase/firestore');
    setLogLevel('silent'); // Prevent RESOURCE_EXHAUSTED logs from spamming

    const app = getApps().length > 0 ? getApps()[0] : initializeApp(config, 'backend-server');
    try {
      firestoreDb = initializeFirestore(app, { experimentalForceLongPolling: true }, config.firestoreDatabaseId || undefined);
    } catch {
      firestoreDb = getFirestore(app, config.firestoreDatabaseId || undefined);
    }

    // Validate real server connection per Firebase integration guidelines
    try {
      await getDocFromServer(doc(firestoreDb, 'system_settings', 'health_check'));
    } catch (connErr: any) {
      if (String(connErr?.message || '').includes('the client is offline')) {
        console.warn('[Firestore Server Bridge] Client offline notice:', connErr.message);
      }
    }

    isFirestoreConnected = true;
    console.log(`✅ [Firestore Server Bridge] Connected to database: ${config.firestoreDatabaseId || 'default'}`);

    // Wire WhatsApp Cloud Session + Live Leader Lease into 'broomies-v2' Firestore
    setWhatsAppCloudHooks({
      saveSession: async (payload: any) => {
        if (!firestoreDb) return;
        await setDoc(doc(firestoreDb, 'system_settings', 'wa_cloud_session'), payload);
      },
      loadSession: async () => {
        if (!firestoreDb) return null;
        const snap = await getDoc(doc(firestoreDb, 'system_settings', 'wa_cloud_session'));
        return snap.exists() ? snap.data() : null;
      },
      clearSession: async () => {
        if (!firestoreDb) return;
        await deleteDoc(doc(firestoreDb, 'system_settings', 'wa_cloud_session'));
        await deleteDoc(doc(firestoreDb, 'system_settings', 'wa_live_leader'));
      },
      saveLeader: async (payload: any) => {
        if (!firestoreDb) return;
        await setDoc(doc(firestoreDb, 'system_settings', 'wa_live_leader'), payload);
      },
      loadLeader: async () => {
        if (!firestoreDb) return null;
        const snap = await getDoc(doc(firestoreDb, 'system_settings', 'wa_live_leader'));
        return snap.exists() ? snap.data() : null;
      }
    });

    // Now that Firestore hooks are wired, restore from Firestore if still disconnected or ensure cloud backup exists
    (async () => {
      try {
        if (!isHoldingLiveSocket() && !getEngineState().alreadyLinkedOnOtherDevice && !isAutoReconnectHalted()) {
          if (!hasExistingSession()) {
            const restored = await restoreSessionFromCloud();
            if (restored) {
              console.log('🚀 [Firestore Bridge] Restored WhatsApp session from Firestore and reconnecting...');
              await startWhatsAppEngine(false);
            }
          } else {
            ensureCloudBackupFromDiskIfEmpty().catch(() => {});
          }
        }
      } catch {}
    })();

    // Real-time listener for deletion tombstones (prevents resurrection of deleted orders)
    onSnapshot(collection(firestoreDb, 'deleted_orders'), (snapshot) => {
      const delCache = cache['deleted_orders'];
      const ordersCache = cache['orders'];
      let purged = 0;
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type !== 'removed') {
          const tomb = { ...change.doc.data(), id };
          delCache.map.set(id, tomb);
          if (ordersCache.map.has(id)) {
            ordersCache.map.delete(id);
            broadcastMutation({ collection: 'orders', action: 'delete', id, data: tomb });
            purged++;
          }
        }
      });
      if (purged > 0) {
        ordersCache.version += 1;
        ordersCache.lastUpdated = Date.now();
        persistToDisk();
      }
    }, () => {});

    // Real-time listener for orders on high-speed server connection
    onSnapshot(collection(firestoreDb, 'orders'), (snapshot) => {
      const c = cache['orders'];
      const delCache = cache['deleted_orders'];
      let changesCount = 0;
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          if (c.map.has(id)) {
            c.map.delete(id);
            broadcastMutation({ collection: 'orders', action: 'delete', id });
            changesCount++;
          }
        } else {
          // Do not resurrect orders that are marked deleted in tombstones
          const tomb: any = delCache.map.get(id);
          const item: any = { ...change.doc.data(), id };
          const incomingTime = new Date(item.updated_at || item.created_at || 0).getTime();
          if (tomb && Number(tomb.deleted_at || 0) > incomingTime) {
            return;
          }

          const existing: any = c.map.get(id);
          if (existing) {
            const existingTime = new Date(existing.updated_at || existing.created_at || 0).getTime();
            if (existingTime > incomingTime) {
              return;
            }
            if (existing.status === 'delivered' && item.status !== 'delivered' && item.status !== 'cancelled') {
              return;
            }
          }
          const merged = existing
            ? {
                ...existing,
                ...item,
                id,
                item_image_url: pickBestImageField(item.item_image_url, existing.item_image_url),
                delivery_photo_url: pickBestImageField(item.delivery_photo_url, existing.delivery_photo_url)
              }
            : item;
          c.map.set(id, merged);
          changesCount++;
          if (change.type === 'modified' || (change.type === 'added' && c.isReady)) {
            broadcastMutation({ collection: 'orders', action: 'update', id, data: merged });
          }
        }
      });
      if (changesCount > 0) {
        c.isReady = true;
        c.lastUpdated = Date.now();
        c.version += 1;
        persistToDisk();
      }
    }, (err) => {
      console.warn('[Firestore Server Bridge] Orders snapshot warning:', err.message);
    });

    // Real-time listener for delivery_partners
    onSnapshot(collection(firestoreDb, 'delivery_partners'), (snapshot) => {
      const c = cache['delivery_partners'];
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          c.map.delete(id);
          broadcastMutation({ collection: 'delivery_partners', action: 'delete', id });
        } else {
          const item = { ...change.doc.data(), id };
          c.map.set(id, item);
          broadcastMutation({ collection: 'delivery_partners', action: 'set', id, data: item });
        }
      });
      c.isReady = true;
      c.lastUpdated = Date.now();
      persistToDisk();
    }, () => {});

    // Real-time listener for outlet_locations
    onSnapshot(collection(firestoreDb, 'outlet_locations'), (snapshot) => {
      const c = cache['outlet_locations'];
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          c.map.delete(id);
          broadcastMutation({ collection: 'outlet_locations', action: 'delete', id });
        } else {
          const item = { ...change.doc.data(), id };
          c.map.set(id, item);
          broadcastMutation({ collection: 'outlet_locations', action: 'set', id, data: item });
        }
      });
      c.isReady = true;
      c.lastUpdated = Date.now();
      persistToDisk();
    }, () => {});

    // Real-time listener for system_settings
    onSnapshot(collection(firestoreDb, 'system_settings'), (snapshot) => {
      const c = cache['system_settings'];
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (id === 'wa_cloud_session' || id === 'wa_live_leader' || id === 'health_check') return;
        if (change.type === 'removed') {
          c.map.delete(id);
          broadcastMutation({ collection: 'system_settings', action: 'delete', id });
        } else {
          const item = { _id: id, id, data: change.doc.data() };
          c.map.set(id, item);
          broadcastMutation({ collection: 'system_settings', action: 'set', id, data: item });
        }
      });
      c.isReady = true;
      c.lastUpdated = Date.now();
      persistToDisk();
    }, () => {});

    // Real-time listener for synced WhatsApp Outbox & Dispatch Logs
    onSnapshot(collection(firestoreDb, 'whatsapp_pending_queue'), (snapshot) => {
      const c = cache['whatsapp_pending_queue'];
      let hasNewItems = false;
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          c.map.delete(id);
          broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'delete', id });
        } else {
          const item = { ...change.doc.data(), id };
          c.map.set(id, item);
          broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'set', id, data: item });
          hasNewItems = true;
        }
      });
      c.isReady = true;
      persistToDisk();
      if (hasNewItems && isHoldingLiveSocket() && !isFlushingWhatsAppQueue) {
        processPendingWhatsAppQueue().catch(() => {});
      }
    }, () => {});

    onSnapshot(collection(firestoreDb, 'whatsapp_logs'), (snapshot) => {
      const c = cache['whatsapp_logs'];
      snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          c.map.delete(id);
          broadcastMutation({ collection: 'whatsapp_logs', action: 'delete', id });
        } else {
          const item = { ...change.doc.data(), id };
          c.map.set(id, item);
          broadcastMutation({ collection: 'whatsapp_logs', action: 'set', id, data: item });
        }
      });
      c.isReady = true;
      persistToDisk();
    }, () => {});

  } catch (err: any) {
    console.warn('[Firestore Server Bridge] Initialization notice:', err.message);
  }
}
tryConnectFirestore();

// Active SSE client connections
const sseClients = new Set<express.Response>();

export function broadcastMutation(mutation: {
  collection: string;
  action: 'set' | 'update' | 'delete' | 'clear';
  id?: string;
  data?: any;
}) {
  const payload = `event: mutation\ndata: ${JSON.stringify(mutation)}\n\n`;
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
// Syncs additions, edits, deletions, and deliveries live bidirectionally!
// =========================================================================
const RTDB_BASE = 'https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app';

export async function syncMutationToRTDB(
  collectionName: string,
  action: 'set' | 'update' | 'delete' | 'clear',
  id?: string,
  data?: any
) {
  try {
    if (action === 'clear') {
      await fetch(`${RTDB_BASE}/${collectionName}.json`, { method: 'DELETE' });
      return;
    }
    if (!id) return;

    if (action === 'delete') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, { method: 'DELETE' });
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

    if (action === 'set') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
    } else if (action === 'update') {
      await fetch(`${RTDB_BASE}/${collectionName}/${id}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
    }

    // If order, sync duplicate documents with same order_number in RTDB as well
    if (collectionName === 'orders' && data && data.order_number) {
      const num = Number(data.order_number);
      if (num > 0) {
        const c = cache['orders'];
        if (c) {
          for (const [otherId, ord] of c.map.entries()) {
            if (otherId !== id && Number(ord.order_number) === num) {
              const dupPayload = { ...ord, ...data, id: otherId };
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

// ETag-optimized + tombstone-aware background sync from live RTDB (downloads 0 bytes when unchanged)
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
                  (ord.status === 'delivered' && existing.status !== 'delivered')
                ) {
                  const merged = {
                    ...existing,
                    ...ord,
                    id,
                    item_image_url: pickBestImageField(ord.item_image_url, existing.item_image_url),
                    delivery_photo_url: pickBestImageField(ord.delivery_photo_url, existing.delivery_photo_url)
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
    setTimeout(periodicSyncRTDB, 20000);
  }
  periodicSyncRTDB();
}, 8000);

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

function getWhatsAppConfig() {
  let existing = cache['system_settings']?.map.get('whatsapp_config');
  if (!existing) {
    existing = { ...DEFAULT_WA_CONFIG };
  } else if (existing.data && typeof existing.data === 'object') {
    existing = { ...DEFAULT_WA_CONFIG, ...existing.data, ...existing, ...existing.data, templates: { ...DEFAULT_WA_CONFIG.templates, ...(existing.data?.templates || existing.templates || {}) } };
  } else {
    existing = { ...DEFAULT_WA_CONFIG, ...existing, templates: { ...DEFAULT_WA_CONFIG.templates, ...(existing.templates || {}) } };
  }

  // Ensure automation rules stay ON by default unless explicitly toggled off by user (userCustomizedRules === true)
  if (!existing.userCustomizedRules) {
    existing.autoConfirmOnCreate = true;
    existing.autoDispatchOnRider = true;
    existing.autoDeliveryComplete = true;
    existing.autoPaymentReminder = true;
    existing.antiBanProtection = true;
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
  } else if (existing.gatewayType && existing.gatewayType !== 'none' && existing.gatewayType !== 'in_house_qr' && existing.connected) {
    // External gateway active
    existing.sessionState = 'connected';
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
}

function enqueueWhatsAppMessage(params: {
  phone: string;
  message: string;
  orderNumber?: number;
  orderId?: string;
  customerName?: string;
  type?: string;
  directWebUrl?: string;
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
    directWebUrl: params.directWebUrl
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
    recipient_phone: `+${recipientPhone}`,
    customer_name: params.customerName || 'Customer',
    order_number: ordNum > 0 ? ordNum : undefined,
    order_id: params.orderId || undefined,
    type: msgType,
    status: 'queued',
    message: String(params.message),
    error: 'WhatsApp unlinked/offline. Safely queued in Outbox; will auto-send the moment WhatsApp is re-linked.',
    direct_url: params.directWebUrl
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
  console.log(`📦 [WhatsApp Outbox] Queued ${msgType} message for Order #${ordNum || 'Custom'} (${recipientPhone}). Total pending: ${queueMap?.size || 0}`);
  return queueItem;
}

let isFlushingWhatsAppQueue = false;

async function processPendingWhatsAppQueue(): Promise<{
  processedCount: number;
  successCount: number;
  failedCount: number;
  remainingCount: number;
}> {
  const engine = getEngineState();
  const queueMap = cache['whatsapp_pending_queue']?.map;
  const currentCount = queueMap?.size || 0;

  if (!isHoldingLiveSocket()) {
    console.log('[WhatsApp Outbox] Local node does not hold live socket.');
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

    console.log(`🚀 [WhatsApp Outbox] Auto-dispatching ${items.length} pending messages via connected phone ${engine.phoneNumber}...`);

    for (const item of items) {
      if (!isHoldingLiveSocket()) {
        console.warn('⚠️ [WhatsApp Outbox] Connection lost during queue processing. Halting flush until reconnected.');
        break;
      }
      const liveState = getEngineState();

      processed++;
      const sendRes = await sendWhatsAppEngineMessage(item.recipientPhone, item.message);

      if (sendRes.success) {
        successCount++;
        queueMap.delete(item.id);
        syncMutationToRTDB('whatsapp_pending_queue', 'delete', item.id).catch(() => {});
        backgroundSyncQueue.push({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id, timestamp: Date.now(), retries: 0 });
        broadcastMutation({ collection: 'whatsapp_pending_queue', action: 'delete', id: item.id });

        const logId = `walog-sent-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const logEntry = {
          id: logId,
          timestamp: new Date().toISOString(),
          recipient_phone: `+${item.recipientPhone}`,
          customer_name: item.customerName || 'Customer',
          order_number: item.orderNumber,
          order_id: item.orderId,
          type: item.type,
          status: 'delivered',
          sent_via: `Official WhatsApp (Auto-Dispatched on Reconnect: ${liveState.phoneNumber})`,
          message: item.message,
          direct_url: item.directWebUrl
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
  if (isHoldingLiveSocket() && (cache['whatsapp_pending_queue']?.map.size || 0) > 0 && !isFlushingWhatsAppQueue) {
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
  const isTrulyConnected = Boolean((engine.connected || engine.alreadyLinkedOnOtherDevice) && engine.phoneNumber);
  const pendingQueueCount = cache['whatsapp_pending_queue']?.map.size || 0;

  // Only auto-start local engine if NOT mirroring a live peer and valid paired creds exist
  if (!isPeerProbe && hasSaved && !engine.connected && !engine.alreadyLinkedOnOtherDevice && !isAutoReconnectHalted() && engine.sessionState === 'disconnected') {
    startWhatsAppEngine(false).catch(() => {});
  }

  // If live socket is connected locally and has pending messages in outbox, auto-flush!
  if (isHoldingLiveSocket() && pendingQueueCount > 0 && !isFlushingWhatsAppQueue) {
    processPendingWhatsAppQueue().catch(() => {});
  }

  const savedIdentity = hasSaved ? extractIdentityFromCreds() : {};
  const isReconnectingExisting = Boolean(hasSaved && !isTrulyConnected && engine.sessionState !== 'pairing' && !isAutoReconnectHalted());

  if (isTrulyConnected) {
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

  res.json({
    success: true,
    ...cfg,
    instanceId: getSelfInstanceId(),
    isSocketHolder: isHoldingLiveSocket(),
    activePeerUrl: getActivePeerUrl(),
    connected: isTrulyConnected,
    alreadyLinkedOnOtherDevice: Boolean(engine.alreadyLinkedOnOtherDevice),
    hasExistingSession: hasSaved,
    savedPhoneNumber: savedIdentity.phoneNumber || engine.phoneNumber || '',
    cloudSynced: Boolean(engine.cloudSynced || hasSaved || engine.alreadyLinkedOnOtherDevice),
    pendingQueueCount,
    isFlushingQueue: isFlushingWhatsAppQueue,
    inHouseEngine: {
      connected: isTrulyConnected,
      sessionState: isTrulyConnected && engine.sessionState !== 'pairing'
        ? 'connected'
        : isReconnectingExisting
          ? 'connecting'
          : engine.sessionState,
      phoneNumber: isTrulyConnected ? (engine.phoneNumber || '') : (savedIdentity.phoneNumber || ''),
      userName: isTrulyConnected ? (engine.userName || 'Broomies Bakery') : (savedIdentity.userName || ''),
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

// 2. POST /api/whatsapp/test-gateway - Real validation of external WhatsApp gateway credentials
apiRouter.post('/whatsapp/test-gateway', async (req, res) => {
  try {
    const { gatewayType, gatewayConfig } = req.body || {};
    if (!gatewayType || gatewayType === 'none') {
      return res.status(400).json({ success: false, error: 'Please select a valid gateway provider.' });
    }

    if (gatewayType === 'ultramsg') {
      const { ultraMsgInstanceId, ultraMsgToken } = gatewayConfig || {};
      if (!ultraMsgInstanceId || !ultraMsgToken) {
        return res.status(400).json({ success: false, error: 'Instance ID and Token are required for UltraMsg.' });
      }
      const testRes = await fetch(`https://api.ultramsg.com/${ultraMsgInstanceId.trim()}/instance/status?token=${ultraMsgToken.trim()}`);
      const testData = await testRes.json();
      if (testData?.status?.account_status === 'authenticated' || testData?.status?.account_status === 'connected') {
        return res.json({
          success: true,
          message: 'UltraMsg connected successfully!',
          connected: true,
          phone: testData?.status?.phone || '',
          details: testData?.status
        });
      } else {
        return res.status(400).json({
          success: false,
          error: testData?.error || testData?.message || 'UltraMsg instance is not authenticated. Please scan the QR code on your UltraMsg dashboard first.',
          raw: testData
        });
      }
    } else if (gatewayType === 'greenapi') {
      const { greenApiInstanceId, greenApiToken } = gatewayConfig || {};
      if (!greenApiInstanceId || !greenApiToken) {
        return res.status(400).json({ success: false, error: 'Instance ID and Token are required for GreenAPI.' });
      }
      const testRes = await fetch(`https://api.green-api.com/waInstance${greenApiInstanceId.trim()}/getStateInstance/${greenApiToken.trim()}`);
      const testData = await testRes.json();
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
          error: `GreenAPI state: ${testData?.stateInstance || 'unauthorized'}. Please scan QR on GreenAPI dashboard.`,
          raw: testData
        });
      }
    } else if (gatewayType === 'meta') {
      const { metaPhoneNumberId, metaAccessToken } = gatewayConfig || {};
      if (!metaPhoneNumberId || !metaAccessToken) {
        return res.status(400).json({ success: false, error: 'Phone Number ID and Access Token are required for Meta Cloud API.' });
      }
      const testRes = await fetch(`https://graph.facebook.com/v19.0/${metaPhoneNumberId.trim()}?access_token=${metaAccessToken.trim()}`);
      const testData = await testRes.json();
      if (testData?.id) {
        return res.json({
          success: true,
          message: 'Meta WhatsApp Cloud API verified successfully!',
          connected: true,
          phone: testData.display_phone_number || '',
          businessName: testData.verified_name || '',
          details: testData
        });
      } else {
        return res.status(400).json({
          success: false,
          error: testData?.error?.message || 'Meta Cloud API validation failed.',
          raw: testData
        });
      }
    } else if (gatewayType === 'custom_webhook') {
      const { customWebhookUrl, customWebhookKey } = gatewayConfig || {};
      if (!customWebhookUrl) {
        return res.status(400).json({ success: false, error: 'Custom Webhook URL is required.' });
      }
      const testRes = await fetch(customWebhookUrl.trim(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(customWebhookKey ? { 'Authorization': `Bearer ${customWebhookKey.trim()}` } : {})
        },
        body: JSON.stringify({ type: 'health_check', timestamp: new Date().toISOString() })
      });
      if (testRes.ok) {
        return res.json({ success: true, message: 'Custom Webhook responded with 200 OK!' });
      } else {
        return res.status(400).json({ success: false, error: `Webhook returned HTTP status ${testRes.status}` });
      }
    }

    return res.status(400).json({ success: false, error: 'Unsupported gateway type' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 3. POST /api/whatsapp/connect-gateway - Save real gateway connection
apiRouter.post('/whatsapp/connect-gateway', (req, res) => {
  try {
    const { gatewayType, gatewayConfig, phoneNumber, businessName } = req.body || {};
    const cfg = getWhatsAppConfig();
    cfg.connected = true;
    cfg.sessionState = 'connected';
    cfg.gatewayType = gatewayType || 'ultramsg';
    cfg.gatewayConfig = {
      ...(cfg.gatewayConfig || {}),
      ...(gatewayConfig || {})
    };
    if (phoneNumber) cfg.phoneNumber = phoneNumber;
    if (businessName) cfg.businessName = businessName;
    cfg.lastSync = new Date().toISOString();

    cache['system_settings']?.map.set('whatsapp_config', cfg);
    persistToDisk();

    res.json({
      success: true,
      message: 'WhatsApp Gateway connected successfully!',
      config: cfg
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 4. POST /api/whatsapp/disconnect - Disconnect session
apiRouter.post('/whatsapp/disconnect', async (req, res) => {
  try {
    await disconnectWhatsAppEngine();
    const cfg = getWhatsAppConfig();
    cfg.connected = false;
    cfg.sessionState = 'disconnected';
    cfg.phoneNumber = '';
    cfg.gatewayType = 'none';
    cfg.qrCode = null;
    cfg.battery = undefined;
    cfg.lastSync = undefined;
    cache['system_settings']?.map.set('whatsapp_config', cfg);
    persistToDisk();

    res.json({
      success: true,
      message: 'WhatsApp session unlinked successfully',
      config: cfg
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 5. GET /api/whatsapp/config
apiRouter.get('/whatsapp/config', (req, res) => {
  res.json({
    success: true,
    config: getWhatsAppConfig()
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
      gatewayConfig: {
        ...current.gatewayConfig,
        ...(updates.gatewayConfig || {})
      },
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
      config: updated
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 7. POST /api/whatsapp/send - Real send via local socket OR live peer relay, gateway, or Outbox
apiRouter.post('/whatsapp/send', async (req, res) => {
  try {
    const { phone, message, orderId, orderNumber, customerName, type = 'custom', strictAuto = false } = req.body || {};
    if (!phone || !message) {
      return res.status(400).json({ success: false, error: 'Phone and message are required' });
    }

    const isRelayHop = req.headers['x-wa-relay-hop'] === '1';
    if (!isRelayHop && !isHoldingLiveSocket()) {
      await syncPeerAndCloudState().catch(() => {});
    }

    const cfg = getWhatsAppConfig();
    let engine = getEngineState();
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const recipientPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
    const directWebUrl = `https://wa.me/${recipientPhone}?text=${encodeURIComponent(message)}`;

    // Priority 0: If another live instance / Cloud Run replica holds the socket, relay via HTTP + Cloud Outbox Command Bus!
    const peerUrl = getActivePeerUrl();
    if (!isRelayHop && !isHoldingLiveSocket() && engine.alreadyLinkedOnOtherDevice) {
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
            body: JSON.stringify({ phone, message, orderId, orderNumber, customerName, type, strictAuto }),
            signal: controller.signal
          }).finally(() => clearTimeout(timer));

          const relayData: any = await relayRes.json().catch(() => null);
          if (relayRes.ok && relayData?.success && !relayData?.queued) {
            const logId = relayData.messageId || `walog-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            const logEntry = relayData.log || {
              id: logId,
              timestamp: new Date().toISOString(),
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

    // Check if either local in-house socket is connected OR external gateway is configured
    let isInHouseConnected = Boolean(isHoldingLiveSocket() && engine.phoneNumber);
    const isGatewayConfigured = Boolean(cfg.connected && cfg.gatewayType && cfg.gatewayType !== 'none' && cfg.gatewayType !== 'in_house_qr');

    // Only attempt local reconnect if NOT mirrored to a live peer and valid registered creds exist
    if (!isInHouseConnected && !isGatewayConfigured && !engine.alreadyLinkedOnOtherDevice) {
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

    if (!isInHouseConnected && !isGatewayConfigured) {
      if (strictAuto) {
        return res.status(400).json({
          success: false,
          queued: false,
          autoConnected: false,
          error: 'Automatic WhatsApp engine is not connected. Please link your WhatsApp account via QR Code or 8-Digit Pairing Code first.'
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
        message: 'WhatsApp is currently unlinked. Message safely stored in Outbox and will auto-send the instant WhatsApp is re-linked.',
        directWebUrl,
        queuedItem
      });
    }

    let realDeliverySuccess = false;
    let gatewayResponse: any = null;
    let sendError: string | null = null;
    let sentVia = 'Unknown';

    // Priority 1: In-House Official WhatsApp Web Socket (Zero external API, authentic delivery)
    if (isInHouseConnected) {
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
    // Priority 2: UltraMsg Real HTTP Dispatch
    else if (cfg.gatewayType === 'ultramsg') {
      sentVia = 'UltraMsg Gateway';
      const { ultraMsgInstanceId, ultraMsgToken } = cfg.gatewayConfig || {};
      if (!ultraMsgInstanceId || !ultraMsgToken) {
        throw new Error('UltraMsg Instance ID and Token are required.');
      }
      const gwRes = await fetch(`https://api.ultramsg.com/${ultraMsgInstanceId.trim()}/messages/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: ultraMsgToken.trim(),
          to: `+${recipientPhone}`,
          body: message
        })
      });
      gatewayResponse = await gwRes.json();
      if (gatewayResponse?.sent === 'true' || gatewayResponse?.id) {
        realDeliverySuccess = true;
      } else {
        sendError = gatewayResponse?.message || gatewayResponse?.error || 'UltraMsg dispatch failed';
      }
    }
    // Priority 3: GreenAPI Real HTTP Dispatch
    else if (cfg.gatewayType === 'greenapi') {
      sentVia = 'GreenAPI Gateway';
      const { greenApiInstanceId, greenApiToken } = cfg.gatewayConfig || {};
      const gwRes = await fetch(`https://api.green-api.com/waInstance${greenApiInstanceId?.trim()}/sendMessage/${greenApiToken?.trim()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: `${recipientPhone}@c.us`,
          message
        })
      });
      gatewayResponse = await gwRes.json();
      if (gatewayResponse?.idMessage) {
        realDeliverySuccess = true;
      } else {
        sendError = gatewayResponse?.message || 'GreenAPI dispatch failed';
      }
    }
    // Priority 4: Meta Cloud API Real HTTP Dispatch
    else if (cfg.gatewayType === 'meta') {
      sentVia = 'Meta Cloud API';
      const { metaPhoneNumberId, metaAccessToken } = cfg.gatewayConfig || {};
      const gwRes = await fetch(`https://graph.facebook.com/v19.0/${metaPhoneNumberId?.trim()}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${metaAccessToken?.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipientPhone,
          type: 'text',
          text: { preview_url: false, body: message }
        })
      });
      gatewayResponse = await gwRes.json();
      if (gatewayResponse?.messages?.[0]?.id) {
        realDeliverySuccess = true;
      } else {
        sendError = gatewayResponse?.error?.message || 'Meta Cloud API dispatch failed';
      }
    }
    // Priority 5: Custom Webhook
    else if (cfg.gatewayType === 'custom_webhook') {
      sentVia = 'Custom Webhook';
      const { customWebhookUrl, customWebhookKey } = cfg.gatewayConfig || {};
      const gwRes = await fetch(customWebhookUrl?.trim() || '', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(customWebhookKey ? { 'Authorization': `Bearer ${customWebhookKey.trim()}` } : {})
        },
        body: JSON.stringify({
          to: recipientPhone,
          message,
          orderId,
          orderNumber,
          customerName,
          type
        })
      });
      gatewayResponse = await gwRes.json().catch(() => ({}));
      if (gwRes.ok) {
        realDeliverySuccess = true;
      } else {
        sendError = `Webhook returned HTTP ${gwRes.status}`;
      }
    }

    const logId = `walog-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const logEntry = {
      id: logId,
      timestamp: new Date().toISOString(),
      recipient_phone: `+${recipientPhone}`,
      customer_name: customerName || 'Customer',
      order_number: Number(orderNumber) || undefined,
      order_id: orderId || undefined,
      type,
      status: realDeliverySuccess ? 'delivered' : 'failed',
      error: sendError || undefined,
      message: String(message),
      sent_via: sentVia,
      device_number: engine.phoneNumber || cfg.phoneNumber || undefined,
      direct_url: directWebUrl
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
      status: 'delivered',
      log: logEntry,
      directWebUrl: strictAuto ? undefined : directWebUrl
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

// 8. GET /api/whatsapp/logs (merged with live peer if mirrored)
apiRouter.get('/whatsapp/logs', async (req, res) => {
  try {
    const isPeerProbe = req.headers['x-wa-peer-probe'] === '1';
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

    const logs = Array.from(merged.values())
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 100);
    res.json({ success: true, logs });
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
    const field: 'delivery_photo_url' | 'item_image_url' =
      req.params.field === 'delivery' ? 'delivery_photo_url' : 'item_image_url';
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

          const mergeSat = (primary: any, secondary: any) => ({
            ...(primary.customer_satisfaction !== undefined
              ? {
                  customer_satisfaction: primary.customer_satisfaction,
                  customer_satisfaction_note: primary.customer_satisfaction_note ?? secondary.customer_satisfaction_note,
                  customer_satisfaction_at: primary.customer_satisfaction_at ?? secondary.customer_satisfaction_at,
                  customer_satisfaction_by: primary.customer_satisfaction_by ?? secondary.customer_satisfaction_by
                }
              : secondary.customer_satisfaction !== undefined
              ? {
                  customer_satisfaction: secondary.customer_satisfaction,
                  customer_satisfaction_note: secondary.customer_satisfaction_note,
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
          const cleanProxyOrPlaceholder = (v: any, field: 'item_image_url' | 'delivery_photo_url') => {
            if (typeof v !== 'string') return undefined;
            const t = v.trim();
            if (!t || t.startsWith('[') || t.startsWith('/api/orders/')) {
              const recovered = findSiblingImageByOrderNumber(c.map, o.order_number, field);
              if (recovered) {
                return isBigBase64(recovered)
                  ? `/api/orders/${o.id}/image/${field === 'delivery_photo_url' ? 'delivery' : 'item'}`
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

          if (itemOverride === undefined && delivOverride === undefined) return o;
          return {
            ...o,
            ...(itemOverride !== undefined ? { item_image_url: itemOverride } : {}),
            ...(delivOverride !== undefined ? { delivery_photo_url: delivOverride } : {})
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
        const restoreImg = (incomingVal: any, prevVal: any, field: 'item_image_url' | 'delivery_photo_url') => {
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
                delivery_photo_url: pickBestImageField(clean.delivery_photo_url, ord.delivery_photo_url)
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
        const restoreImg = (incomingVal: any, prevVal: any, field: 'item_image_url' | 'delivery_photo_url') => {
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
                delivery_photo_url: pickBestImageField(merged.delivery_photo_url, ord.delivery_photo_url)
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

app.use('/api', apiRouter);

export default app;
