// Content-addressed storage for image blobs (docs/DESIGN.md §9).
//
// A blob's id is the base64url SHA-256 of its bytes, checked on every put, so
// whatever a peer sends either matches a hash some signed post committed to or
// is refused.
//
// Blobs that `keep(hash)` protects (your own images, those of people you
// follow) are never evicted. The rest form a cache: once it holds more than
// `cacheBytes`, the least recently used blobs go first.
//
// Events: 'blob' (hash) when a blob is added.

import { Emitter } from './emitter.js';
import { hashB64url } from './crypto.js';

export const DEFAULT_CACHE_BYTES = 100 * 1024 * 1024;
const TOUCH_PERSIST_MS = 10 * 60_000; // lastUsed is written back at most this often per blob
const PRUNE_DELAY_MS = 2_000;

export class BlobStore extends Emitter {
  #backend;
  #cacheBytes;
  #keep;
  #pinned = new Set(); // hashes kept for this session whatever keep() says
  #meta = new Map(); // hash -> { hash, bytes, lastUsed, stored }  (stored: lastUsed as persisted)
  #pruneTimer = null;
  #pruning = null;

  /**
   * @param {object}   backend
   * @param {object}   [options]
   * @param {number}   [options.cacheBytes]  room for blobs that keep() doesn't protect
   * @param {Function} [options.keep]        (hash) => true for blobs that must never be evicted
   */
  constructor(backend, { cacheBytes = DEFAULT_CACHE_BYTES, keep = () => false } = {}) {
    super();
    this.#backend = backend;
    this.#cacheBytes = cacheBytes;
    this.#keep = keep;
  }

  async open() {
    for (const meta of await this.#backend.loadBlobMeta()) {
      this.#meta.set(meta.hash, { ...meta, stored: meta.lastUsed });
    }
    return this;
  }

  setKeep(keep) {
    this.#keep = keep;
  }

  /**
   * Never evict these blobs during this session, whatever keep() says. A
   * restore pins the images it brings: they become "your own" only once the
   * page reloads with the restored identity.
   */
  pin(hashes) {
    for (const hash of hashes) this.#pinned.add(hash);
  }

  #kept(hash) {
    return this.#pinned.has(hash) || this.#keep(hash);
  }

  has(hash) {
    return this.#meta.has(hash);
  }

  /** Bytes held: { total, cached } (cached = not protected by keep()). */
  usage() {
    let total = 0;
    let cached = 0;
    for (const meta of this.#meta.values()) {
      total += meta.bytes;
      if (!this.#kept(meta.hash)) cached += meta.bytes;
    }
    return { total, cached };
  }

  /** The blob's bytes (Uint8Array), or null. Marks it as used unless touch is false. */
  async get(hash, { touch = true } = {}) {
    const meta = this.#meta.get(hash);
    if (!meta) return null;
    const bytes = await this.#backend.getBlob(hash);
    if (!bytes) {
      this.#meta.delete(hash); // lost behind our back (e.g. storage cleared)
      return null;
    }
    if (touch) {
      meta.lastUsed = Date.now();
      if (meta.lastUsed - meta.stored > TOUCH_PERSIST_MS) {
        meta.stored = meta.lastUsed;
        this.#backend.putBlobMeta(this.#record(meta)).catch(() => {});
      }
    }
    return bytes;
  }

  /**
   * Store `bytes` under `hash` if they hash to it. Returns true if stored (or
   * already held), false if the bytes don't match the hash.
   */
  async put(hash, bytes) {
    if (this.#meta.has(hash)) return true;
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if ((await hashB64url(data)) !== hash) return false;
    if (this.#meta.has(hash)) return true;
    const now = Date.now();
    const meta = { hash, bytes: data.length, lastUsed: now, stored: now };
    await this.#backend.putBlob(this.#record(meta), data);
    this.#meta.set(hash, meta);
    this.emit('blob', hash);
    this.#schedulePrune();
    return true;
  }

  /** Evict unprotected blobs, least recently used first, until the cache fits. Returns the hashes removed. */
  prune() {
    this.#pruning ??= this.#prune().finally(() => (this.#pruning = null));
    return this.#pruning;
  }

  async #prune() {
    clearTimeout(this.#pruneTimer);
    this.#pruneTimer = null;
    const cached = [...this.#meta.values()].filter((meta) => !this.#kept(meta.hash));
    let size = cached.reduce((n, meta) => n + meta.bytes, 0);
    if (size <= this.#cacheBytes) return [];
    cached.sort((a, b) => a.lastUsed - b.lastUsed);
    const removed = [];
    for (const meta of cached) {
      if (size <= this.#cacheBytes) break;
      size -= meta.bytes;
      removed.push(meta.hash);
    }
    await this.#backend.deleteBlobs(removed);
    for (const hash of removed) this.#meta.delete(hash);
    return removed;
  }

  #schedulePrune() {
    if (this.#pruneTimer) return;
    this.#pruneTimer = setTimeout(() => this.prune().catch(() => {}), PRUNE_DELAY_MS);
    this.#pruneTimer.unref?.(); // Node: don't keep a test run alive
  }

  #record({ hash, bytes, lastUsed }) {
    return { hash, bytes, lastUsed };
  }

  close() {
    clearTimeout(this.#pruneTimer);
  }
}
