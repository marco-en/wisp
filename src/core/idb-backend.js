// IndexedDB storage backend (browser only).
//
// Object stores:
//   messages  { id, msg }   keyPath 'id', index 'author' on msg.author
//   meta      any value     out-of-line keys (identity keys, settings, ...)

const DB_VERSION = 1;

function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

export class IdbBackend {
  #db = null;

  constructor(name) {
    this.name = name;
  }

  async open() {
    const request = indexedDB.open(this.name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('messages')) {
        db.createObjectStore('messages', { keyPath: 'id' }).createIndex('author', 'msg.author');
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    this.#db = await done(request);
    // Let a newer version of the app (in another tab) upgrade the schema.
    this.#db.onversionchange = () => this.#db.close();
  }

  async loadMessages() {
    return done(this.#db.transaction('messages', 'readonly').objectStore('messages').getAll());
  }

  async putMessage(entry) {
    // Strict durability: a message we've published may already have been sent
    // to peers. Losing it in a crash would make us reuse its seq and fork our log.
    const tx = this.#db.transaction('messages', 'readwrite', { durability: 'strict' });
    tx.objectStore('messages').put(entry);
    return committed(tx);
  }

  async getMeta(key) {
    return done(this.#db.transaction('meta', 'readonly').objectStore('meta').get(key));
  }

  async setMeta(key, value) {
    const tx = this.#db.transaction('meta', 'readwrite', { durability: 'strict' });
    tx.objectStore('meta').put(value, key);
    return committed(tx);
  }

  close() {
    this.#db?.close();
    this.#db = null;
  }
}
