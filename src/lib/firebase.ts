import { initializeApp, getApps } from 'firebase/app';
import { getDatabase, ref, onValue, set, update, remove, get as rtdbGet, goOffline } from 'firebase/database';
import {
  getFirestore,
  collection as fsCollection,
  doc as fsDoc,
  query as fsQuery,
  where as fsWhere,
  onSnapshot as fsOnSnapshot,
  setDoc as fsSetDoc,
  deleteDoc as fsDeleteDoc,
  getDocFromServer,
  writeBatch as fsWriteBatch,
  Timestamp
} from 'firebase/firestore';
import appletFirebaseConfig from '../../firebase-applet-config.json';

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

// Secondary App connected to Broomies authoritative Cloud Firestore ('broomies-v2')
const firestoreApp =
  getApps().find((a) => a.name === 'broomies-firestore') ||
  initializeApp(appletFirebaseConfig, 'broomies-firestore');
export const firestoreDb = getFirestore(
  firestoreApp,
  (appletFirebaseConfig as any).firestoreDatabaseId || undefined
);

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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errMessage = error instanceof Error ? error.message : String(error);
  const errInfo: FirestoreErrorInfo = {
    error: errMessage,
    operationType,
    path,
    authInfo: {
      userId: undefined,
      email: null
    }
  };
  if (errMessage.includes('Missing or insufficient permissions') || errMessage.includes('permission-denied')) {
    console.error('Firestore Error:', JSON.stringify(errInfo));
  } else {
    console.warn(`[Firestore ${operationType}] (${path || 'root'}):`, errMessage);
  }
  return errInfo;
}

// Validate Cloud Firestore connectivity on boot without blocking UI
if (typeof window !== 'undefined') {
  getDocFromServer(fsDoc(firestoreDb, 'system_settings', 'health_check')).catch((err) => {
    const msg = String(err?.message || '');
    if (msg.includes('the client is offline')) {
      console.warn('[Firestore] Client appears offline; falling back to local cache & server SSE.');
    }
  });
}

export const disableNetwork = async () => {
  goOffline(db);
};

// Recursively strip undefined properties for Firestore compatibility
function stripUndefined<T>(val: T): T {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(stripUndefined) as unknown as T;
  if (typeof val === 'object' && !(val instanceof Timestamp) && !(val instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return val;
}

function getFsDocRef(pathStr: string) {
  const clean = pathStr.replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  if (parts.length < 2) return null;
  return fsDoc(firestoreDb, parts[0], ...parts.slice(1));
}

function mirrorSetToFirestore(pathStr: string, data: any, merge = true): Promise<void> {
  const refObj = getFsDocRef(pathStr);
  if (!refObj) return Promise.resolve();
  const cleaned = stripUndefined(data);
  return fsSetDoc(refObj, cleaned, { merge }).catch((err) => {
    handleFirestoreError(err, OperationType.WRITE, pathStr);
  });
}

function mirrorDeleteToFirestore(pathStr: string): Promise<void> {
  const refObj = getFsDocRef(pathStr);
  if (!refObj) return Promise.resolve();
  return fsDeleteDoc(refObj).catch((err) => {
    handleFirestoreError(err, OperationType.DELETE, pathStr);
  });
}

// Custom implementations mimicking Firestore API backed by RTDB + mirrored to broomies-v2 Firestore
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

  // Also subscribe to broomies-v2 Firestore for lightweight non-order docs/collections
  let unsubscribeFs: (() => void) | null = null;
  if (path !== 'orders') {
    try {
      if (isDoc) {
        const refObj = getFsDocRef(path);
        if (refObj) {
          unsubscribeFs = fsOnSnapshot(
            refObj,
            (snap) => {
              if (snap.exists()) {
                onNext({
                  exists: () => true,
                  id: snap.id,
                  data: () => snap.data()
                });
              }
            },
            (err) => handleFirestoreError(err, OperationType.GET, path)
          );
        }
      } else {
        const colRef = fsCollection(firestoreDb, path);
        unsubscribeFs = fsOnSnapshot(
          colRef,
          (snap) => {
            if (snap.empty) return;
            const docs: any[] = [];
            snap.forEach((d) => {
              const val = d.data();
              if (filterData(val, constraints)) {
                docs.push({
                  id: d.id,
                  data: () => val,
                  ref: `${path}/${d.id}`
                });
              }
            });
            if (docs.length > 0) {
              onNext({
                empty: false,
                docs,
                forEach: (cb: any) => docs.forEach(cb),
                metadata: { fromCache: snap.metadata.fromCache }
              });
            }
          },
          (err) => handleFirestoreError(err, OperationType.LIST, path)
        );
      }
    } catch {}
  }

  return () => {
    unsubscribeRtdb();
    if (unsubscribeFs) unsubscribeFs();
  };
};

/**
 * Incremental delta listener backed by broomies-v2 Firestore docChanges().
 * Streams single-doc adds, edits, and deletes without downloading 109 MB full trees.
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
    const colRef = fsCollection(firestoreDb, collectionPath);
    let qRef: any = colRef;

    // For orders, listen to all mutations updated within the last N hours (default 48h) so historical bloat stays 0 KB
    if (collectionPath === 'orders') {
      const hours = callbacks.recentWindowHours ?? 48;
      const cutoffIso = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
      qRef = fsQuery(colRef, fsWhere('updated_at', '>=', cutoffIso));
    }

    return fsOnSnapshot(
      qRef,
      (snapshot: any) => {
        snapshot.docChanges().forEach((change: any) => {
          const docId = change.doc.id;
          if (change.type === 'removed') {
            callbacks.onRemove?.(docId);
          } else {
            callbacks.onAddOrUpdate(docId, { ...change.doc.data(), id: docId });
          }
        });
      },
      (err: any) => {
        handleFirestoreError(err, OperationType.LIST, collectionPath);
        callbacks.onError?.(err);
      }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, collectionPath);
    return () => {};
  }
}

export const setDoc = async (docPath: any, data: any, options?: { merge?: boolean }) => {
  const finalPath = typeof docPath === 'string' ? docPath : docPath?.path || String(docPath);
  const dbRef = ref(db, finalPath);
  const cleaned = stripUndefined(data);

  // Dual-write to RTDB & broomies-v2 Firestore
  mirrorSetToFirestore(finalPath, cleaned, options?.merge ?? true);
  if (options?.merge) {
    return update(dbRef, cleaned);
  } else {
    return set(dbRef, cleaned);
  }
};

export const deleteDoc = async (docPath: any) => {
  const finalPath = typeof docPath === 'string' ? docPath : docPath?.path || String(docPath);
  const dbRef = ref(db, finalPath);

  mirrorDeleteToFirestore(finalPath);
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
  const fsOps: Array<{ type: 'set' | 'delete'; path: string; data?: any; merge?: boolean }> = [];

  return {
    set: (docPath: any, data: any, options?: { merge?: boolean }) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      const cleaned = stripUndefined(data);
      updatesObj[finalPath] = cleaned;
      fsOps.push({ type: 'set', path: finalPath, data: cleaned, merge: options?.merge ?? true });
    },
    delete: (docPath: any) => {
      const finalPath = typeof docPath === 'string' ? docPath : docPath?.ref || String(docPath);
      updatesObj[finalPath] = null; // null deletes the path in RTDB
      fsOps.push({ type: 'delete', path: finalPath });
    },
    commit: async () => {
      const entries = Object.entries(updatesObj);
      if (entries.length === 0) return;

      // Mirror batch to broomies-v2 Firestore asynchronously in chunks of 400
      (async () => {
        try {
          for (let i = 0; i < fsOps.length; i += 400) {
            const slice = fsOps.slice(i, i + 400);
            const batch = fsWriteBatch(firestoreDb);
            let opCount = 0;
            for (const op of slice) {
              const refObj = getFsDocRef(op.path);
              if (!refObj) continue;
              if (op.type === 'delete') {
                batch.delete(refObj);
                opCount++;
              } else {
                batch.set(refObj, op.data, { merge: op.merge ?? true });
                opCount++;
              }
            }
            if (opCount > 0) {
              await batch.commit();
            }
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, 'batch');
        }
      })();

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
