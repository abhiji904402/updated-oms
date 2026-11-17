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
  set,
  update,
  remove,
  get as rtdbGet,
  goOffline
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

function stripUndefinedOnly<T>(val: T): T {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(stripUndefinedOnly) as unknown as T;
  if (typeof val === 'object' && !(val instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedOnly(v);
      }
    }
    return out as T;
  }
  return val;
}

// Custom implementations mimicking Firestore API backed 100% by Firebase Realtime Database (no Cloud Firestore daily write quota)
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

  // Never download full 'orders' tree via onValue; orders use slim API + SSE + delta listener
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
 * Incremental delta listener backed by Firebase Realtime Database child listeners.
 * Uses limitToLast(30) for 'orders' so we never download the full 109 MB tree.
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
  try {
    const baseRef = ref(db, collectionPath);
    const listenRef = collectionPath === 'orders' ? rtdbQuery(baseRef, limitToLast(30)) : baseRef;
    const cutoffMs =
      collectionPath === 'orders'
        ? Date.now() - (callbacks.recentWindowHours ?? 48) * 60 * 60 * 1000
        : 0;

    const handleChild = (snap: any) => {
      const id = snap.key;
      const val = snap.val();
      if (!id || !val || typeof val !== 'object') return;
      if (cutoffMs > 0) {
        const ts = new Date(val.updated_at || val.created_at || 0).getTime();
        if (ts > 0 && ts < cutoffMs) return;
      }
      callbacks.onAddOrUpdate(id, { ...val, id });
    };

    const unsubAdded = onChildAdded(listenRef, handleChild, (err) => callbacks.onError?.(err));
    const unsubChanged = onChildChanged(listenRef, handleChild, (err) => callbacks.onError?.(err));
    const unsubRemoved = onChildRemoved(
      listenRef,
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
  const cleaned = stripUndefinedOnly(data);

  if (options?.merge) {
    return update(dbRef, cleaned);
  } else {
    return set(dbRef, cleaned);
  }
};

export const deleteDoc = async (docPath: any) => {
  const finalPath = typeof docPath === 'string' ? docPath : docPath?.path || String(docPath);
  const dbRef = ref(db, finalPath);
  return remove(dbRef);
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

  return {
    set: (docPath: any, data: any, _options?: { merge?: boolean }) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      updatesObj[finalPath] = stripUndefinedOnly(data);
    },
    delete: (docPath: any) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      updatesObj[finalPath] = null; // null deletes the path in RTDB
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
    }
  };
};
