/** Persists room credentials (not file data) so a reloaded tab can rejoin its room. */
export interface SavedSession {
  role: 'sender' | 'receiver';
  roomId: string;
  token: string;
  receiverToken?: string;
  savedAt: number;
}

const DB = 'directdrop';
const STORE = 'session';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = fn(db.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function saveSession(s: SavedSession): Promise<void> {
  try {
    await tx('readwrite', (st) => st.put(s, 'current'));
  } catch {
    /* private mode: fine */
  }
}

export async function loadSession(maxAgeMs = 12 * 3600_000): Promise<SavedSession | null> {
  try {
    const s = (await tx('readonly', (st) => st.get('current'))) as SavedSession | undefined;
    return s && Date.now() - s.savedAt < maxAgeMs ? s : null;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  try {
    await tx('readwrite', (st) => st.delete('current'));
  } catch {
    /* ignore */
  }
}
