// Image policy (DESIGN.md §7.2): which blobs to fetch, when, and which to keep.
//
//   - Your own images, and those of people you follow, are kept for good
//     (both versions, once held), so followers can serve them while the
//     author is offline.
//   - Display versions of followed authors' posts are prefetched in the
//     background, newest first, unless prefetching is off or the connection
//     is metered. Sensitive posts are never prefetched.
//   - Everything else is fetched when the UI asks (a post near the screen,
//     the viewer zooming in) and lives in the cache.
//
// Events: 'change' (hash) when a blob's status changes.

import { Emitter } from '../core/emitter.js';
import { ImageIndex, imagesOf } from '../core/images.js';
import { linkDevices } from '../core/devices.js';
import { followsOf } from '../core/views.js';
import { PRIORITY } from './blob-exchange.js';

export const PREFETCH_MODES = Object.freeze(['always', 'unmetered', 'never']);
const PREFETCH_DELAY_MS = 1_000;

export class Media extends Emitter {
  #store;
  #blobs;
  #exchange;
  #me;
  #prefetch;
  #isMetered;
  #index;
  #keepers = null; // Set(every log of me and of the people I follow), rebuilt when that may change
  #prefetchTimer = null;
  #unsubscribe = [];

  /**
   * @param {object}       options
   * @param {Store}        options.store
   * @param {BlobStore}    options.blobs
   * @param {BlobExchange} options.exchange
   * @param {string}       options.me
   * @param {string}       [options.prefetch]   'always' | 'unmetered' | 'never'
   * @param {Function}     [options.isMetered]  () => true on a metered connection
   */
  constructor({ store, blobs, exchange, me, prefetch = 'unmetered', isMetered = () => false }) {
    super();
    this.#store = store;
    this.#blobs = blobs;
    this.#exchange = exchange;
    this.#me = me;
    this.#prefetch = PREFETCH_MODES.includes(prefetch) ? prefetch : 'unmetered';
    this.#isMetered = isMetered;
    this.#index = new ImageIndex(store);
  }

  start() {
    this.#blobs.setKeep((hash) => this.keeps(hash));
    this.#unsubscribe.push(
      this.#store.on('message', (entry) => this.#onMessage(entry)),
      this.#exchange.on('change', (hash) => this.emit('change', hash)),
      this.#blobs.on('blob', (hash) => this.emit('change', hash)),
    );
    this.#schedulePrefetch();
    return this;
  }

  stop() {
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe = [];
    clearTimeout(this.#prefetchTimer);
  }

  get index() {
    return this.#index;
  }

  get prefetch() {
    return this.#prefetch;
  }

  /** 'ready' | 'fetching' | 'queued' | 'waiting' | 'idle' (see BlobExchange). */
  status(hash) {
    return this.#exchange.status(hash);
  }

  /** Fetch a blob some post references, ahead of background prefetching. */
  request(hash) {
    this.#want(hash, PRIORITY.visible);
  }

  /** Ask again the peers that said they don't have `hash`. */
  retry(hash) {
    this.request(hash);
    this.#exchange.retry(hash);
  }

  /** The blob's bytes, or null if not held. */
  bytes(hash) {
    return this.#blobs.get(hash);
  }

  /** True for blobs that are never evicted: referenced by your posts or those of people you follow. */
  keeps(hash) {
    if (!this.#keepers) {
      const links = linkDevices(this.#store);
      this.#keepers = new Set([this.#me, ...followsOf(this.#store, this.#me).keys()].flatMap((person) => links.logsOf(person)));
    }
    return this.#index.referencedBy(hash, this.#keepers);
  }

  setPrefetch(mode) {
    if (!PREFETCH_MODES.includes(mode) || mode === this.#prefetch) return;
    this.#prefetch = mode;
    this.refresh();
  }

  /** Re-apply the prefetch rule, e.g. after the connection type changed. */
  refresh() {
    if (!this.#prefetchAllowed()) this.#exchange.drop(PRIORITY.prefetch);
    this.#schedulePrefetch();
  }

  // ------------------------------------------------------------ internals

  #onMessage(entry) {
    const { author, type } = entry.msg;
    this.#index.add(entry);
    // A follow of ours, or a device joining someone's logs: who we keep images of may change.
    if (type === 'device' || (type === 'follow' && this.#keepers?.has(author))) {
      this.#keepers = null;
      this.#schedulePrefetch(); // someone new to prefetch for
    }
    if (imagesOf(entry.msg).length && this.keeps(entry.msg.body.images[0].hash)) this.#schedulePrefetch();
  }

  #want(hash, priority) {
    const ref = this.#index.get(hash);
    if (!ref) return; // only blobs a signed post committed to
    this.#exchange.want(hash, { bytes: ref.bytes, author: ref.authors.values().next().value, priority });
  }

  #prefetchAllowed() {
    return this.#prefetch === 'always' || (this.#prefetch === 'unmetered' && !this.#isMetered());
  }

  #schedulePrefetch() {
    if (this.#prefetchTimer) return;
    this.#prefetchTimer = setTimeout(() => {
      this.#prefetchTimer = null;
      this.#runPrefetch();
    }, PREFETCH_DELAY_MS);
    this.#prefetchTimer.unref?.();
  }

  #runPrefetch() {
    if (!this.#prefetchAllowed()) return;
    this.#keepers = null;
    this.keeps(''); // rebuild the set
    const posts = [];
    for (const author of this.#keepers) {
      for (const entry of this.#store.entries(author)) {
        if (imagesOf(entry.msg).length && !entry.msg.body.sensitive) posts.push(entry);
      }
    }
    posts.sort((a, b) => b.msg.ts - a.msg.ts); // newest first: the exchange serves equal priorities in order
    for (const entry of posts) {
      for (const image of entry.msg.body.images) {
        if (!this.#blobs.has(image.hash)) this.#want(image.hash, PRIORITY.prefetch);
      }
    }
  }
}
