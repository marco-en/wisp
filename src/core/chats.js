// Conversations: the service that turns `dm` messages into readable history,
// and writes new ones (docs/MESSAGING.md, stage A).
//
// A DM is a message in the sender's own log (chat.js), so this is the one part
// of the app that cannot read what it holds until it tries. Every `dm` that
// reaches this device is opened once, with our X25519 key; the ones that open
// are ours, the rest belong to conversations between other people and are
// never tried again.
//
//   - **Opening once.** A trial decryption costs a key agreement per entry in
//     the box, so repeating it for every DM in the store on every startup
//     would cost more as the network grows. The plaintext of what opened is
//     kept (`chatMessages`), and how far each log has been scanned is kept
//     with it (`chatScan`), so a restart opens nothing it has opened before
//     and retries nothing that was never ours.
//   - **The plaintext is a second copy of private content**, in the clear in
//     IndexedDB. It adds no exposure in stage A: the ciphertext is right
//     beside it and our key opens it. Stage B, where a message key is
//     discarded after use, is where this copy becomes the only one.
//   - **A DM from a device log** (§3.2) is attributed to the person that
//     device belongs to. One can arrive before the `device` message that links
//     it, which would make `from` disagree with the log's person; those are
//     held aside with their payload and re-checked as links arrive, rather
//     than dropped for good.
//
// A conversation is keyed by the other person (their root id). Its state is
// local and published nowhere: whether it was accepted, what has been read.
//
// Events: 'change' whenever the history, a read mark or a conversation's state
// changed.

import { Emitter } from './emitter.js';
import { linkDevices } from './devices.js';
import { followsOf } from './views.js';
import { MAX_PAYLOAD_BYTES, blobsOf, messageFrom, openPayload, payloadOf, plaintextOf, sealPayload } from './chat.js';
import { isAuthorId } from './feed.js';

const SCAN_KEY = 'chatScan';
const STATE_KEY = 'chatState';
// Payloads held aside for a device link that may never come (see #tryOpen).
const MAX_DEFERRED = 64;
// A burst of incoming messages costs one pass over the logs, not one each.
const PASS_DELAY_MS = 50;

/**
 * A failure with something to say to the person. Carries a `code` the
 * interface translates (DESIGN.md §10); the English message is the fallback.
 */
export class ChatError extends Error {
  constructor(message, code, params = {}) {
    super(message);
    this.name = 'ChatError';
    this.code = code;
    this.params = params;
  }
}

/** Sort time: the sender's claim, never later than when this device saw it (DESIGN.md §4). */
const timeOf = (message) => Math.min(message.ts, message.receivedAt);

const oldestFirst = (a, b) => timeOf(a) - timeOf(b) || (a.id < b.id ? -1 : 1);

/**
 * The X25519 key someone published in their profile, or null. Profiles count
 * only in the root log (§3.2), so that is the only log read here.
 */
export function encKeyOf(store, person) {
  let enc = null;
  for (const { msg } of store.entries(person)) if (msg.type === 'profile') enc = msg.body.enc;
  return enc;
}

export class Chats extends Emitter {
  #backend;
  #store;
  #blobs;
  #identity;
  #messages = new Map(); // message id -> record
  #deferred = new Map(); // message id -> { entry, payload }: opened, but its log's person isn't known yet
  #scanned = new Map(); // log -> the seq up to which it has been tried
  #read = new Map(); // partner -> sort time of the newest message read
  #accepted = new Set();
  #declined = new Set();
  #queue = Promise.resolve();
  #pending = false; // a pass is already scheduled
  #dirty = new Set(); // message ids not yet written
  #scanning = true;
  #snapshot = null;
  #refs = null; // attachment hash -> { bytes, author, keep }, rebuilt on demand
  #unsubscribe = null;

  /**
   * @param {object}    options
   * @param {object}    options.backend   storage (IdbBackend or MemoryBackend)
   * @param {Store}     options.store
   * @param {BlobStore} options.blobs     attachments, as ciphertext
   * @param {object}    options.identity
   */
  constructor({ backend, store, blobs, identity }) {
    super();
    this.#backend = backend;
    this.#store = store;
    this.#blobs = blobs;
    this.#identity = identity;
  }

  /** Load what was opened before, open what has arrived since, then follow the store. */
  async open() {
    for (const record of await this.#backend.loadChatMessages()) this.#messages.set(record.id, record);
    const scan = (await this.#backend.getMeta(SCAN_KEY)) ?? {};
    for (const [log, seq] of Object.entries(scan)) if (isAuthorId(log) && Number.isInteger(seq)) this.#scanned.set(log, seq);
    const state = (await this.#backend.getMeta(STATE_KEY)) ?? {};
    for (const [partner, at] of Object.entries(state.read ?? {})) if (isAuthorId(partner)) this.#read.set(partner, Number(at) || 0);
    for (const partner of state.accepted ?? []) if (isAuthorId(partner)) this.#accepted.add(partner);
    for (const partner of state.declined ?? []) if (isAuthorId(partner)) this.#declined.add(partner);

    // Through the queue, not directly: a message can arrive while the first
    // pass runs, and two passes at once would open the same entry twice.
    this.#unsubscribe = this.#store.on('message', () => this.#schedule());
    await this.#schedule();
    this.#scanning = false;
    this.#invalidate();
    return this;
  }

  stop() {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /** True until the first pass over the store has finished. */
  get scanning() {
    return this.#scanning;
  }

  // ------------------------------------------------------------ reads

  /**
   * Everything the interface needs, rebuilt when something changed:
   *   { conversations, unreadTotal, requests, scanning }
   * conversations: [{ partner, messages, last, unread, state }], newest first.
   */
  snapshot() {
    if (this.#snapshot) return this.#snapshot;
    const byPartner = new Map();
    for (const message of this.#messages.values()) {
      if (!byPartner.has(message.partner)) byPartner.set(message.partner, []);
      byPartner.get(message.partner).push(message);
    }
    const follows = followsOf(this.#store, this.#identity.id);
    const conversations = [];
    for (const [partner, messages] of byPartner) {
      messages.sort(oldestFirst);
      const readAt = this.#read.get(partner) ?? 0;
      const unread = messages.filter((m) => !m.outgoing && timeOf(m) > readAt).length;
      conversations.push({
        partner,
        messages,
        last: messages[messages.length - 1],
        unread,
        state: this.#stateOf(partner, messages, follows),
      });
    }
    conversations.sort((a, b) => timeOf(b.last) - timeOf(a.last));
    const open = conversations.filter((c) => c.state === 'open');
    this.#snapshot = Object.freeze({
      scanning: this.#scanning,
      conversations,
      open,
      requests: conversations.filter((c) => c.state === 'request'),
      unreadTotal: open.reduce((n, c) => n + c.unread, 0),
    });
    return this.#snapshot;
  }

  /** One conversation, or an empty one for a person never written to. */
  conversation(partner) {
    return (
      this.snapshot().conversations.find((c) => c.partner === partner) ?? {
        partner,
        messages: [],
        last: null,
        unread: 0,
        state: 'open',
      }
    );
  }

  /** The people we have a conversation with: the logs to keep asking peers for. */
  partners() {
    return new Set(this.snapshot().conversations.filter((c) => c.state !== 'declined').map((c) => c.partner));
  }

  /**
   * What an attachment blob is, for the image layer (DESIGN.md §7.2, which
   * otherwise only knows the blobs a signed post names): its ciphertext
   * length, a log that holds it, and that it is never evicted.
   */
  blobRef(hash) {
    if (!this.#refs) {
      this.#refs = new Map();
      for (const message of this.#messages.values()) {
        for (const version of blobsOf(message)) {
          // The first message to carry a blob is the log to ask peers for.
          if (!this.#refs.has(version.hash)) this.#refs.set(version.hash, { bytes: version.bytes, author: message.author, keep: true });
        }
      }
    }
    return this.#refs.get(hash) ?? null;
  }

  /** Whether someone can be written to at all: a DM needs the key from their profile. */
  canWriteTo(partner) {
    return Boolean(encKeyOf(this.#store, partner));
  }

  // ------------------------------------------------------------ writes

  /**
   * Seal a message to `partner` and append it to our log. `images` are the
   * results of chat.js `encryptImage`, each { entry, blobs }.
   * Throws ChatError for anything the person should be told about.
   */
  async send(partner, { text = '', images = [] } = {}) {
    if (!isAuthorId(partner)) throw new ChatError('not a person', 'chat.badPartner');
    const recipientEnc = encKeyOf(this.#store, partner);
    if (!recipientEnc) throw new ChatError('no published encryption key', 'chat.noKey');
    let payload;
    try {
      payload = payloadOf({ from: this.#identity.id, to: partner, text, images: images.map((image) => image.entry) });
    } catch {
      throw new ChatError('nothing to send', 'chat.empty');
    }
    if (plaintextSize(payload) > MAX_PAYLOAD_BYTES) throw new ChatError('message too long', 'chat.tooLong');

    // Blobs before the message, so a peer that sees it can fetch them at once.
    for (const blob of images.flatMap((image) => image.blobs)) {
      if (!(await this.#blobs.put(blob.hash, blob.bytes))) throw new ChatError('an attachment did not match its hash', 'chat.badAttachment');
    }
    const body = await sealPayload({ recipientEnc, ownEnc: this.#identity.encryptionPublicKey, payload });
    const entry = await this.#store.publish(this.#identity, 'dm', body);
    // Publishing emitted 'message', which scheduled a pass; wait for it, so
    // the caller sees the conversation it just wrote to.
    await this.#schedule();
    this.accept(partner);
    return entry;
  }

  /** Mark everything in a conversation as read. */
  markRead(partner) {
    const { messages } = this.conversation(partner);
    if (!messages.length) return;
    const newest = timeOf(messages[messages.length - 1]);
    if ((this.#read.get(partner) ?? 0) >= newest) return;
    this.#read.set(partner, newest);
    this.#saveState();
    this.#invalidate();
  }

  /** Take a conversation out of the requests list. Sending to someone does this too. */
  accept(partner) {
    if (this.#accepted.has(partner) && !this.#declined.has(partner)) return;
    this.#accepted.add(partner);
    this.#declined.delete(partner);
    this.#saveState();
    this.#invalidate();
  }

  /** Hide a conversation. Nothing is sent: the other side learns nothing. */
  decline(partner) {
    if (this.#declined.has(partner)) return;
    this.#declined.add(partner);
    this.#accepted.delete(partner);
    this.#saveState();
    this.#invalidate();
  }

  /**
   * Remove a conversation's messages from this device. The sealed messages
   * stay in the logs they belong to, ours included — an append-only log cannot
   * forget (DESIGN.md §11) — but they are not opened again here, because the
   * scan has passed them.
   */
  async forget(partner) {
    const ids = [...this.#messages.values()].filter((m) => m.partner === partner).map((m) => m.id);
    if (!ids.length) return;
    for (const id of ids) this.#messages.delete(id);
    this.#read.delete(partner);
    await this.#backend.deleteChatMessages(ids);
    await this.#saveState();
    this.#invalidate();
  }

  // ------------------------------------------------------------ internals

  #stateOf(partner, messages, follows) {
    if (this.#declined.has(partner)) return 'declined';
    if (partner === this.#identity.id) return 'open';
    if (this.#accepted.has(partner) || follows.has(partner)) return 'open';
    // A conversation we started is one we accepted, whatever the lists say.
    return messages.some((m) => m.outgoing) ? 'open' : 'request';
  }

  /**
   * Queue a pass. A peer's catch-up brings hundreds of messages in a burst,
   * and a pass looks at every log, so the passes are coalesced: one per burst
   * rather than one per message.
   */
  #schedule() {
    if (this.#pending) return this.#queue;
    this.#pending = true;
    this.#queue = this.#queue
      .then(() => new Promise((resolve) => setTimeout(resolve, PASS_DELAY_MS)))
      .then(() => {
        this.#pending = false;
        return this.#run();
      })
      .catch((err) => {
        this.#pending = false;
        console.warn('reading messages failed', err);
      });
    return this.#queue;
  }

  /** Open every `dm` not tried yet, then write what came of it. */
  async #run() {
    const links = linkDevices(this.#store);
    const personOf = links.rootOf;
    let changed = false;
    for (const log of this.#store.authors()) {
      const from = this.#scanned.get(log) ?? 0;
      const latest = this.#store.latest(log);
      if (!latest || latest.seq <= from) continue;
      for (const entry of this.#store.entries(log, from)) {
        if (entry.msg.type !== 'dm') continue;
        if (await this.#tryOpen(entry, personOf)) changed = true;
      }
      this.#scanned.set(log, latest.seq);
      changed = true; // the marker moved, even if nothing opened
    }
    // A device link may have arrived since: re-check what was held aside. The
    // payload is already open, so this costs nothing but the check.
    for (const [id, held] of this.#deferred) {
      const message = messageFrom({ entry: held.entry, payload: held.payload, personOf, me: this.#identity.id });
      if (!message) continue;
      this.#deferred.delete(id);
      this.#messages.set(id, message);
      this.#dirty.add(id);
      changed = true;
    }
    if (changed) await this.#persist();
  }

  /** True if this entry changed anything. */
  async #tryOpen(entry, personOf) {
    if (this.#messages.has(entry.id) || this.#deferred.has(entry.id)) return false;
    const payload = await openPayload(this.#identity, entry.msg.body);
    if (!payload) return false; // someone else's conversation, or malformed
    const message = messageFrom({ entry, payload, personOf, me: this.#identity.id });
    if (message) {
      this.#messages.set(entry.id, message);
      this.#dirty.add(entry.id);
      return true;
    }
    // Sealed to our key, but `from` is not the person this log is known to
    // belong to. A `device` message linking it may still arrive, so the
    // payload is held rather than dropped — bounded, because a sender could
    // otherwise fill this with claims that will never become true.
    if (this.#deferred.size < MAX_DEFERRED) this.#deferred.set(entry.id, { entry, payload });
    return false;
  }

  async #persist() {
    const records = [...this.#dirty].map((id) => this.#messages.get(id)).filter(Boolean);
    this.#dirty.clear();
    if (records.length) await this.#backend.putChatMessages(records);
    await this.#backend.setMeta(SCAN_KEY, Object.fromEntries(this.#scanned));
    this.#invalidate();
  }

  #saveState() {
    return this.#backend
      .setMeta(STATE_KEY, {
        read: Object.fromEntries(this.#read),
        accepted: [...this.#accepted],
        declined: [...this.#declined],
      })
      .catch((err) => console.warn('saving conversation state failed', err));
  }

  #invalidate() {
    this.#snapshot = null;
    this.#refs = null;
    this.emit('change');
  }
}

/** Bytes a payload takes once padded: what decides whether it can be sealed. */
const plaintextSize = (payload) => {
  try {
    return plaintextOf(payload).length;
  } catch {
    return Infinity; // too long for the largest bucket
  }
};
