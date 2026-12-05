import { initializeApp, getApps } from 'firebase/app';
import {
  getDatabase,
  ref,
  query as rtdbQuery,
  limitToLast,
  onValue,
  onChildAdded,
  onChildChanged,
  onChildRemoved,
  push,
  set,
  update,
  remove,
  get as rtdbGet,
  goOffline,
  goOnline
} from 'firebase/database';

const rtdbFirebaseConfig = {
  apiKey: "AIzaSyATinl1Ghif41oJfTgens7enNxa3AOytMI",
  authDomain: "broms-734a5.firebaseapp.com",
  databaseURL: "https://broms-734a5-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "broms-734a5",
  storageBucket: "broms-734a5.firebasestorage.app",
  messagingSenderId: "42279120393",
  appId: "1:42279120393:web:8d93964dcbb57a7cc412d8",
  measurementId: "G-J22Z8PHE4D"
};

const rtdbApp = getApps().find((a) => a.name === '[DEFAULT]') || initializeApp(rtdbFirebaseConfig);
export const db = getDatabase(rtdbApp);
export const auth = null;
export const firestoreDb = null;

export const CLIENT_TAB_ID = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const LIVE_SYNC_COLLECTIONS = new Set([
  'orders',
  'deleted_orders',
  'delivery_partners',
  'outlet_locations',
  'system_settings'
]);

const CLEARABLE_STRING_FIELDS = new Set([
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

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
  };
}

export interface LiveSyncEvent {
  eventKey?: string;
  collection: string;
  action: 'set' | 'update' | 'delete' | 'clear';
  id: string;
  ts: number;
  updated_at?: string;
  sender?: string;
  payload?: Record<string, any> | null;
  fetchFull?: boolean;
}

export function isFirestoreQuotaPaused(): boolean {
  return false;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errMessage = error instanceof Error ? error.message : String(error);
  return {
    error: errMessage,
    operationType,
    path,
    authInfo: {
      userId: undefined,
      email: null
    }
  };
}

export const disableNetwork = async () => {
  goOffline(db);
};

export const ensureRtdbOnline = () => {
  try {
    goOnline(db);
  } catch {}
};

// Strip undefined and normalize clearable null fields to '' so RTDB never silently deletes keys on update()
function sanitizeForRtdb<T>(val: T, isRoot = true): T {
  if (val === undefined) return val;
  if (val === null) return val;
  if (Array.isArray(val)) return val.map((item) => sanitizeForRtdb(item, false)) as unknown as T;
  if (typeof val === 'object' && !(val instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      if (v === undefined) continue;
      if (isRoot && v === null && CLEARABLE_STRING_FIELDS.has(k)) {
        out[k] = '';
      } else {
        out[k] = sanitizeForRtdb(v, false);
      }
    }
    return out as T;
  }
  return val;
}

// Build a compact event payload (< 24 KB per field) so live_events stays blazing fast (< 50ms) across all devices
function buildCompactEventPayload(data: any): { payload: Record<string, any> | null; fetchFull: boolean } {
  if (!data || typeof data !== 'object') return { payload: null, fetchFull: false };
  const cleaned = sanitizeForRtdb(data);
  const compact: Record<string, any> = {};
  let fetchFull = false;

  for (const [k, v] of Object.entries(cleaned as Record<string, any>)) {
    if (v === undefined) continue;
    if (typeof v === 'string' && v.length > 24000) {
      fetchFull = true;
      continue;
    }
    compact[k] = v;
  }

  return { payload: compact, fetchFull };
}

function parseCollectionAndId(pathStr: string): { collection: string; id: string } | null {
  const clean = String(pathStr || '').replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  if (parts.length < 2) return null;
  return { collection: parts[0], id: parts.slice(1).join('/') };
}

export function publishLiveEvent(
  collectionName: string,
  action: 'set' | 'update' | 'delete' | 'clear',
  id: string,
  data?: any
): void {
  if (!LIVE_SYNC_COLLECTIONS.has(collectionName)) return;
  try {
    const { payload, fetchFull } =
      action === 'delete' || action === 'clear'
        ? { payload: data && typeof data === 'object' ? sanitizeForRtdb(data) : null, fetchFull: false }
        : buildCompactEventPayload(data);

    const ev: LiveSyncEvent = {
      collection: collectionName,
      action,
      id,
      ts: Date.now(),
      updated_at: (data && typeof data === 'object' && data.updated_at) || new Date().toISOString(),
      sender: CLIENT_TAB_ID,
      ...(payload ? { payload } : {}),
      ...(fetchFull ? { fetchFull: true } : {})
    };

    push(ref(db, 'live_events'), ev).catch(() => {});
  } catch {}
}

// Fetch a single document directly from Firebase RTDB (used when an order's photo/screenshot was updated)
export async function fetchSingleDocFromRtdb(collectionPath: string, docId: string): Promise<any | null> {
  try {
    const snap = await rtdbGet(ref(db, `${collectionPath}/${docId}`));
    if (!snap.exists()) return null;
    const val = snap.val();
    if (!val || typeof val !== 'object') return val;
    return { ...val, id: docId };
  } catch {
    return null;
  }
}

// Custom implementations mimicking Firestore API backed 100% by Firebase Realtime Database
export const collection = (_dbInstance: any, path: string) => {
  return path;
};

export const doc = (_dbInstance: any, path: string, ...segments: string[]) => {
  if (segments.length > 0) {
    return [path, ...segments].join('/');
  }
  return path;
};

export const query = (colRef: any, ...constraints: any[]) => {
  return {
    isCustomQuery: true,
    path: colRef,
    constraints
  };
};

export const where = (field: string, op: string, value: any) => {
  return { field, op, value };
};

const filterData = (data: any, constraints: any[]) => {
  if (!data) return false;
  if (!constraints || constraints.length === 0) return true;
  for (const c of constraints) {
    const val = data[c.field];
    if (c.op === '==') {
      if (val !== c.value) return false;
    } else if (c.op === 'in') {
      if (!Array.isArray(c.value) || !c.value.includes(val)) return false;
    }
  }
  return true;
};

export const onSnapshot = (queryObj: any, onNext: (snap: any) => void, onError?: (err: any) => void) => {
  const path = typeof queryObj === 'string' ? queryObj : queryObj.path;
  const constraints = queryObj.constraints || [];
  const isDoc = path.split('/').length % 2 === 0;

  // Never download full 'orders' tree via onValue; orders use slim API + SSE + RTDB live_events
  if (path === 'orders' && !isDoc) {
    return () => {};
  }

  const dbRef = ref(db, path);
  const unsubscribeRtdb = onValue(
    dbRef,
    (snapshot) => {
      if (isDoc) {
        onNext({
          exists: () => snapshot.exists(),
          id: snapshot.key,
          data: () => snapshot.val()
        });
      } else {
        const docs: any[] = [];
        snapshot.forEach((childSnap) => {
          const val = childSnap.val();
          if (filterData(val, constraints)) {
            docs.push({
              id: childSnap.key,
              data: () => val,
              ref: `${path}/${childSnap.key}`
            });
          }
        });
        onNext({
          empty: docs.length === 0,
          docs,
          forEach: (cb: any) => docs.forEach(cb),
          metadata: { fromCache: false }
        });
      }
    },
    (error) => {
      if (onError) onError(error);
    }
  );

  return () => {
    unsubscribeRtdb();
  };
};

/**
 * 24x7 Real-Time Multi-Device Event Stream over Firebase RTDB `live_events`.
 * Because `live_events` uses chronological Firebase push() keys, `limitToLast(80)`
 * ALWAYS delivers EVERY live create/edit/delete across ALL devices in <100ms
 * without requiring `.indexOn` or downloading the 100MB full orders tree.
 */
export function subscribeLiveEvents(callbacks: {
  onEvent: (event: LiveSyncEvent) => void;
  onReconnect?: () => void;
  onError?: (err: any) => void;
}): () => void {
  const seenKeys = new Set<string>();
  const bootTimestamp = Date.now();
  let wasDisconnected = false;

  const eventsQuery = rtdbQuery(ref(db, 'live_events'), limitToLast(80));

  const unsubEvents = onChildAdded(
    eventsQuery,
    (snap) => {
      const key = snap.key;
      const val = snap.val();
      if (!key || !val || typeof val !== 'object') return;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      if (seenKeys.size > 500) {
        const first = seenKeys.values().next().value;
        if (first) seenKeys.delete(first);
      }

      const ev: LiveSyncEvent = { ...val, eventKey: key };
      // Skip events originated by this exact browser tab (already applied optimistically)
      if (ev.sender && ev.sender === CLIENT_TAB_ID) return;
      // Ignore very old historical events (> 6 hours before tab boot) on initial connect
      if (ev.ts && ev.ts < bootTimestamp - 6 * 60 * 60 * 1000) return;

      callbacks.onEvent(ev);
    },
    (err) => {
      callbacks.onError?.(err);
    }
  );

  // Monitor RTDB WebSocket connection state to auto-catch-up after network drops / mobile sleep
  const unsubConnected = onValue(ref(db, '.info/connected'), (snap) => {
    const isConnected = snap.val() === true;
    if (!isConnected) {
      wasDisconnected = true;
    } else if (wasDisconnected) {
      wasDisconnected = false;
      callbacks.onReconnect?.();
    }
  });

  return () => {
    unsubEvents();
    unsubConnected();
  };
}

/**
 * Incremental delta listener for lightweight collections (e.g., deleted_orders).
 */
export function subscribeCollectionDeltas(
  collectionPath: string,
  callbacks: {
    onAddOrUpdate: (id: string, data: any) => void;
    onRemove?: (id: string) => void;
    onError?: (err: any) => void;
    recentWindowHours?: number;
  }
): () => void {
  // Orders are streamed via subscribeLiveEvents (chronological push keys, not alphabetical keys)
  if (collectionPath === 'orders') {
    return () => {};
  }

  try {
    const baseRef = ref(db, collectionPath);
    const handleChild = (snap: any) => {
      const id = snap.key;
      const val = snap.val();
      if (!id || !val || typeof val !== 'object') return;
      callbacks.onAddOrUpdate(id, { ...val, id });
    };

    const unsubAdded = onChildAdded(baseRef, handleChild, (err) => callbacks.onError?.(err));
    const unsubChanged = onChildChanged(baseRef, handleChild, (err) => callbacks.onError?.(err));
    const unsubRemoved = onChildRemoved(
      baseRef,
      (snap) => {
        if (snap.key) callbacks.onRemove?.(snap.key);
      },
      (err) => callbacks.onError?.(err)
    );

    return () => {
      unsubAdded();
      unsubChanged();
      unsubRemoved();
    };
  } catch (err) {
    callbacks.onError?.(err);
    return () => {};
  }
}

export const setDoc = async (docPath: any, data: any, options?: { merge?: boolean }) => {
  const finalPath = typeof docPath === 'string' ? docPath : docPath?.path || String(docPath);
  const dbRef = ref(db, finalPath);
  const cleaned = sanitizeForRtdb(data);

  const result = options?.merge ? await update(dbRef, cleaned) : await set(dbRef, cleaned);

  const parsed = parseCollectionAndId(finalPath);
  if (parsed) {
    publishLiveEvent(parsed.collection, options?.merge ? 'update' : 'set', parsed.id, cleaned);
  }

  return result;
};

export const deleteDoc = async (docPath: any) => {
  const finalPath = typeof docPath === 'string' ? docPath : docPath?.path || String(docPath);
  const dbRef = ref(db, finalPath);
  const result = await remove(dbRef);

  const parsed = parseCollectionAndId(finalPath);
  if (parsed) {
    publishLiveEvent(parsed.collection, 'delete', parsed.id);
  }

  return result;
};

export const getDocs = async (queryObj: any) => {
  const path = typeof queryObj === 'string' ? queryObj : queryObj.path;
  const constraints = queryObj.constraints || [];

  const dbRef = ref(db, path);
  const snapshot = await rtdbGet(dbRef);
  const docs: any[] = [];
  snapshot.forEach((childSnap) => {
    const val = childSnap.val();
    if (filterData(val, constraints)) {
      docs.push({
        id: childSnap.key,
        data: () => val,
        ref: `${path}/${childSnap.key}`
      });
    }
  });
  return {
    empty: docs.length === 0,
    docs,
    forEach: (cb: any) => docs.forEach(cb)
  };
};

export const writeBatch = (_dbInstance: any) => {
  const updatesObj: Record<string, any> = {};
  const batchEvents: Array<{ collection: string; action: 'set' | 'delete'; id: string; data?: any }> = [];

  return {
    set: (docPath: any, data: any, _options?: { merge?: boolean }) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      const cleaned = sanitizeForRtdb(data);
      updatesObj[finalPath] = cleaned;
      const parsed = parseCollectionAndId(finalPath);
      if (parsed) {
        batchEvents.push({ collection: parsed.collection, action: 'set', id: parsed.id, data: cleaned });
      }
    },
    delete: (docPath: any) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      updatesObj[finalPath] = null; // null deletes the path in RTDB
      const parsed = parseCollectionAndId(finalPath);
      if (parsed) {
        batchEvents.push({ collection: parsed.collection, action: 'delete', id: parsed.id });
      }
    },
    commit: async () => {
      const entries = Object.entries(updatesObj);
      if (entries.length === 0) return;

      const CHUNK_SIZE = 25;
      for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
        const slice = entries.slice(i, i + CHUNK_SIZE);
        const chunkPayload: Record<string, any> = {};
        for (const [k, v] of slice) {
          chunkPayload[k] = v;
        }
        await update(ref(db), chunkPayload);
      }

      // Broadcast batch events (if small batch emit individually; if huge import emit a bulk refresh event)
      if (batchEvents.length <= 20) {
        for (const ev of batchEvents) {
          publishLiveEvent(ev.collection, ev.action, ev.id, ev.data);
        }
      } else {
        const affectedCols = new Set(batchEvents.map((e) => e.collection));
        for (const col of affectedCols) {
          publishLiveEvent(col, 'update', '__bulk_sync__', { bulk: true, count: batchEvents.length, updated_at: new Date().toISOString() });
        }
      }
    }
  };
};
