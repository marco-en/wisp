// In-memory storage backend, for tests and ephemeral sessions.
// Same interface as IdbBackend.

export class MemoryBackend {
  #messages = new Map();
  #meta = new Map();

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

  close() {}
}
