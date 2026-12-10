// In-memory storage backend, for tests and ephemeral sessions.
// Same interface as IdbBackend.

export class MemoryBackend {
  #messages = new Map();
  #meta = new Map();
  #blobs = new Map(); // hash -> Uint8Array
  #blobMeta = new Map(); // hash -> { hash, bytes, lastUsed }
  #chatMessages = new Map(); // message id -> the opened DM (src/core/chats.js)

  async open() {}

  async loadMessages() {
    return [...this.#messages.values()].map((entry) => structuredClone(entry));
  }

  async putMessage(entry) {
    // Copy, as IndexedDB would, so later mutation of the caller's object can't leak in.
    this.#messages.set(entry.id, structuredClone(entry));
  }

  async getMeta(key) {
    return this.#meta.get(key);
  }

  async setMeta(key, value) {
    this.#meta.set(key, value);
  }

  async loadBlobMeta() {
    return [...this.#blobMeta.values()].map((meta) => ({ ...meta }));
  }

  async getBlob(hash) {
    const bytes = this.#blobs.get(hash);
    return bytes ? bytes.slice() : undefined;
  }

  async putBlob(meta, bytes) {
    this.#blobs.set(meta.hash, bytes.slice());
    this.#blobMeta.set(meta.hash, { ...meta });
  }

  async putBlobMeta(meta) {
    if (this.#blobs.has(meta.hash)) this.#blobMeta.set(meta.hash, { ...meta });
  }

  async loadChatMessages() {
    return [...this.#chatMessages.values()].map((record) => structuredClone(record));
  }

  async putChatMessages(records) {
    for (const record of records) this.#chatMessages.set(record.id, structuredClone(record));
  }

  async deleteChatMessages(ids) {
    for (const id of ids) this.#chatMessages.delete(id);
  }

  async deleteBlobs(hashes) {
    for (const hash of hashes) {
      this.#blobs.delete(hash);
      this.#blobMeta.delete(hash);
    }
  }

  close() {}
}
