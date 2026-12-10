// Image policy (DESIGN.md §7.2): which blobs to fetch, when, and which to keep.
//
//   - Your own images, and those of people you follow, are kept for good
//     (both versions, once held), so followers can serve them while the
//     author is offline. So are the images of posts you rewisped or quoted
//     (DESIGN.md §4.3): your followers see those posts because of you.
//   - Display versions of followed authors' posts are prefetched in the
//     background, newest first, unless prefetching is off or the connection
//     is metered, and so are the posts they passed on. Sensitive posts are
//     never prefetched.
//   - Everything else is fetched when the UI asks (a post near the screen,
//     the viewer zooming in) and lives in the cache.
//
// Events: 'change' (hash) when a blob's status changes.

import { Emitter } from '../core/emitter.js';
import { ImageIndex, imagesOf, variantsOf } from '../core/images.js';
import { quoteOf, rewispOf } from '../core/refs.js';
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
  #sources = []; // where blob references come from besides signed posts (addSource)
  // Rebuilt together whenever what we keep may have changed.
  #keepers = null; // Set(every log of me and of the people I follow)
  #passedOn = null; // Set(hash): the images of posts I rewisped or quoted
  #targets = null; // [message id]: posts me and my follows passed on, newest first
  #targetIds = null; // the same ids, for lookups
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

  /**
   * Another place a blob reference can come from, beside the signed posts of
   * `ImageIndex`: (hash) => { bytes, author, keep } or null.
   *
   * DM attachments need it (docs/MESSAGING.md §8): their hashes live in a
   * sealed payload, which this layer cannot read, and the bytes are
   * ciphertext — so the size to expect and the log to ask for it come from the
   * conversation service instead. `keep: true` means never evict it.
   */
  addSource(source) {
    this.#sources.push(source);
  }

  /** Fetch a blob a signed post or a source references, ahead of background prefetching. */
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

  /**
   * True for blobs that are never evicted: referenced by your posts or those
   * of people you follow, or by a post you passed on (DESIGN.md §4.3).
   */
  keeps(hash) {
    if (!this.#keepers) this.#rebuild();
    if (this.#passedOn.has(hash) || this.#index.referencedBy(hash, this.#keepers)) return true;
    return this.#fromSources(hash)?.keep === true;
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
    if (type === 'device' || (type === 'follow' && this.#keepers?.has(author))) this.#invalidate();
    // A post we or a followed person passed on, or that post arriving at last.
    if (this.#keepers?.has(author) && (type === 'rewisp' || quoteOf(entry.msg))) this.#invalidate();
    if (type === 'post' && this.#targetIds?.has(entry.id)) this.#invalidate();
    if (imagesOf(entry.msg).length && this.keeps(entry.msg.body.images[0].hash)) this.#schedulePrefetch();
  }

  /** Forget what we keep; it is rebuilt on the next question and before prefetching. */
  #invalidate() {
    this.#keepers = null;
    this.#passedOn = null;
    this.#schedulePrefetch();
  }

  #rebuild() {
    const links = linkDevices(this.#store);
    const follows = [...followsOf(this.#store, this.#me).keys()];
    this.#keepers = new Set([this.#me, ...follows].flatMap((person) => links.logsOf(person)));
    this.#passedOn = new Set();
    this.#targets = [];
    for (const person of [this.#me, ...follows]) {
      for (const id of this.#passedOnBy(links, person)) {
        this.#targets.push(id);
        // Only our own: a post we passed on is ours to serve. What the people
        // we follow passed on is prefetched with the feed, not kept.
        if (person !== this.#me) continue;
        for (const image of imagesOf(this.#store.get(id)?.msg)) {
          for (const variant of variantsOf(image)) this.#passedOn.add(variant.hash);
        }
      }
    }
    this.#targetIds = new Set(this.#targets);
  }

  /**
   * The posts a person passed on, newest reference first: the targets of their
   * rewisps that are on, and the posts they quoted (a quote can't be undone).
   */
  #passedOnBy(links, person) {
    const rewisped = new Map(); // message id -> whether the latest rewisp is on
    const quoted = new Set();
    const when = new Map(); // message id -> the newest time they pointed at it
    const events = [];
    for (const log of links.logsOf(person)) {
      for (const entry of this.#store.entries(log)) {
        if (!links.counts(entry)) break;
        const rewisp = rewispOf(entry.msg);
        const quote = quoteOf(entry.msg);
        if (rewisp) events.push({ id: rewisp.target.id, on: rewisp.value, ts: entry.msg.ts });
        if (quote) events.push({ id: quote.id, quote: true, ts: entry.msg.ts });
      }
    }
    for (const event of events.sort((a, b) => a.ts - b.ts)) {
      if (event.quote) quoted.add(event.id);
      else rewisped.set(event.id, event.on);
      when.set(event.id, event.ts);
    }
    const ids = [...quoted, ...[...rewisped].filter(([, on]) => on).map(([id]) => id)];
    return [...new Set(ids)].sort((a, b) => when.get(b) - when.get(a));
  }

  #fromSources(hash) {
    for (const source of this.#sources) {
      const ref = source(hash);
      if (ref) return ref;
    }
    return null;
  }

  #want(hash, priority) {
    const ref = this.#index.get(hash);
    if (ref) {
      this.#exchange.want(hash, { bytes: ref.bytes, author: ref.authors.values().next().value, priority });
      return;
    }
    // Not in a signed post: a DM attachment, or nothing we know of. A blob
    // nobody committed to a size for is never asked for (DESIGN.md §7.2).
    const extra = this.#fromSources(hash);
    if (extra) this.#exchange.want(hash, { bytes: extra.bytes, author: extra.author ?? null, priority });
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
    this.#rebuild();
    const wanted = new Map(); // message id -> entry, so a post counts once
    const add = (entry) => {
      if (entry && imagesOf(entry.msg).length && !entry.msg.body.sensitive) wanted.set(entry.id, entry);
    };
    for (const author of this.#keepers) for (const entry of this.#store.entries(author)) add(entry);
    for (const id of this.#targets) add(this.#store.get(id)); // what we and our follows passed on
    const posts = [...wanted.values()].sort((a, b) => b.msg.ts - a.msg.ts); // newest first: the exchange serves equal priorities in order
    for (const entry of posts) {
      for (const image of entry.msg.body.images) {
        if (!this.#blobs.has(image.hash)) this.#want(image.hash, PRIORITY.prefetch);
      }
    }
  }
}
