// IndexedDB storage backend (browser only).
//
// Object stores:
//   messages  { id, msg }   keyPath 'id', index 'author' on msg.author
//   meta      any value     out-of-line keys (identity keys, settings, ...)
//   blobs     Uint8Array    out-of-line key: the blob's hash            (v2)
//   blobMeta  { hash, bytes, lastUsed }  keyPath 'hash', loaded at startup (v2)
//   chatMessages  { id, partner, ... }  keyPath 'id'                     (v3)
//
// Blob bytes and their metadata live apart so startup reads only the small
// records, never the images.
//
// chatMessages holds the plaintext of the DMs this device has opened
// (docs/MESSAGING.md): a sealed message costs a key agreement to open, so
// opening it once and keeping the result is what stops a startup from
// re-trying every DM ever received.

const DB_VERSION = 3;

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
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      if (!db.objectStoreNames.contains('blobMeta')) db.createObjectStore('blobMeta', { keyPath: 'hash' });
      if (!db.objectStoreNames.contains('chatMessages')) db.createObjectStore('chatMessages', { keyPath: 'id' });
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

  async loadBlobMeta() {
    return done(this.#db.transaction('blobMeta', 'readonly').objectStore('blobMeta').getAll());
  }

  async getBlob(hash) {
    const value = await done(this.#db.transaction('blobs', 'readonly').objectStore('blobs').get(hash));
    return value === undefined ? undefined : new Uint8Array(value);
  }

  async putBlob(meta, bytes) {
    // Default durability: a blob lost in a crash is fetched again from peers.
    const tx = this.#db.transaction(['blobs', 'blobMeta'], 'readwrite');
    tx.objectStore('blobs').put(bytes, meta.hash);
    tx.objectStore('blobMeta').put(meta);
    return committed(tx);
  }

  async putBlobMeta(meta) {
    const tx = this.#db.transaction('blobMeta', 'readwrite');
    tx.objectStore('blobMeta').put(meta);
    return committed(tx);
  }

  async loadChatMessages() {
    return done(this.#db.transaction('chatMessages', 'readonly').objectStore('chatMessages').getAll());
  }

  async putChatMessages(records) {
    if (!records.length) return;
    // Strict durability: losing one would not lose the message — the sealed
    // form is in a log — but the scan marker beside it would stop this device
    // ever opening it again.
    const tx = this.#db.transaction('chatMessages', 'readwrite', { durability: 'strict' });
    for (const record of records) tx.objectStore('chatMessages').put(record);
    return committed(tx);
  }

  async deleteChatMessages(ids) {
    if (!ids.length) return;
    const tx = this.#db.transaction('chatMessages', 'readwrite', { durability: 'strict' });
    for (const id of ids) tx.objectStore('chatMessages').delete(id);
    return committed(tx);
  }

  async deleteBlobs(hashes) {
    if (!hashes.length) return;
    const tx = this.#db.transaction(['blobs', 'blobMeta'], 'readwrite');
    for (const hash of hashes) {
      tx.objectStore('blobs').delete(hash);
      tx.objectStore('blobMeta').delete(hash);
    }
    return committed(tx);
  }

  close() {
    this.#db?.close();
    this.#db = null;
  }
}
