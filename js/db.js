// IndexedDB: sessions (JSON) and audio takes (raw samples) live in separate stores,
// so autosaving a session never rewrites megabytes of audio.

let dbp;

function open() {
  return (dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('nano-daw', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('sessions', { keyPath: 'id' });
      db.createObjectStore('audio', { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}

async function run(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    const maybe = fn(tx);
    if (maybe) maybe.onsuccess = () => { result = maybe.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const listSessions = async () =>
  ((await run('sessions', 'readonly', tx => tx.objectStore('sessions').getAll())) || [])
    .sort((a, b) => b.updatedAt - a.updatedAt);

export const getSession = id => run('sessions', 'readonly', tx => tx.objectStore('sessions').get(id));

export const putSession = s => run('sessions', 'readwrite', tx => { tx.objectStore('sessions').put(s); });

export const deleteSession = id =>
  run(['sessions', 'audio'], 'readwrite', tx => {
    tx.objectStore('sessions').delete(id);
    const cur = tx.objectStore('audio').index('sessionId').openKeyCursor(IDBKeyRange.only(id));
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { tx.objectStore('audio').delete(c.primaryKey); c.continue(); }
    };
  });

/** rec = { id, sessionId, sampleRate, pcm: ArrayBuffer of Float32 samples } */
export const putAudio = rec => run('audio', 'readwrite', tx => { tx.objectStore('audio').put(rec); });

export const getAudio = id => run('audio', 'readonly', tx => tx.objectStore('audio').get(id));

export const audioIds = sessionId =>
  run('audio', 'readonly', tx => tx.objectStore('audio').index('sessionId').getAllKeys(IDBKeyRange.only(sessionId)));

export const deleteAudio = id => run('audio', 'readwrite', tx => { tx.objectStore('audio').delete(id); });
