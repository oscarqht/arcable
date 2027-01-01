// Shared by the background and the standalone editor, not preferences or recipes.
const DB_NAME = 'arcable-screenshot-handoff';
const STORE = 'screenshots';
const LIFETIME_MS = 24 * 60 * 60 * 1000;

async function withStore(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE);
      store.createIndex('expiresAt', 'expiresAt');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.onabort = () => reject(tx.error ?? new Error('Screenshot storage transaction aborted'));
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request?.result);
    });
  } finally {
    db.close();
  }
}

export function pruneExpiredScreenshots() {
  return withStore('readwrite', (store) => {
    const cursor = store.index('expiresAt').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    cursor.onsuccess = () => {
      if (!cursor.result) return;
      store.delete(cursor.result.primaryKey);
      cursor.result.continue();
    };
  });
}

export async function saveScreenshot(blob) {
  await pruneExpiredScreenshots();
  const id = crypto.randomUUID();
  await withStore('readwrite', (store) => store.add({ blob, expiresAt: Date.now() + LIFETIME_MS }, id));
  return id;
}

export async function readScreenshot(id) {
  const entry = await withStore('readonly', (store) => store.get(id));
  return entry?.expiresAt > Date.now() ? entry.blob : null;
}

export async function removeScreenshot(id) {
  await withStore('readwrite', (store) => store.delete(id));
}
